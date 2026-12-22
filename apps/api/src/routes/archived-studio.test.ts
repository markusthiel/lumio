import Fastify, { type FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A studio in the billing archive is offline for its visitors, and one in
 * read-only mode takes no changes from them. Both depend on the studio the
 * gallery, page or upload link belongs to, not on the host of the request:
 * here every request arrives on a host that resolves to another studio, or
 * to none.
 */
const OWNER = "t-owner";
const state = vi.hoisted(() => ({
  subs: {} as Record<string, { readOnlySince: Date | null; archivedSince: Date | null }>,
  hostTenant: "",
  session: null as unknown,
}));

vi.mock("../config.js", async (importOriginal) => {
  const { config } = await importOriginal<typeof import("../config.js")>();
  return { config: { ...config, BILLING_ENABLED: true, DEPLOYMENT_MODE: "multi" } };
});

const tenant = { status: "active", customerAccountsEnabled: true, name: "S", displayName: null };
const gallery = {
  id: "g1",
  slug: "wedding",
  tenantId: OWNER,
  title: "Wedding",
  status: "live",
  expiresAt: null,
  passwordHash: null,
  publicAccess: true,
  downloadEnabled: true,
  downloadOriginalsEnabled: true,
  downloadWebEnabled: true,
  commentsEnabled: true,
  heroUrl: null,
  heroFileId: null,
  eventLogoUrl: `t/${OWNER}/galleries/g1/assets/logo-0123456789abcdef.png`,
  slideshowAudioUrl: null,
  tenant,
};
const page = {
  id: "p1",
  tenantId: OWNER,
  slug: "portfolio",
  title: "Portfolio",
  access: "public",
  passwordHash: null,
  heroUrl: null,
  heroFileId: null,
  tenant,
};
const link = {
  id: "l1",
  token: "tok",
  label: "Guests",
  active: true,
  passwordHash: null,
  expiresAt: null,
  maxFiles: null,
  maxBytesTotal: null,
  maxFileBytes: null,
  uploadCount: 0,
  bytesUploaded: BigInt(0),
  galleryId: "g1",
  gallery: { ...gallery, tenant: { ...tenant, maxUploadMib: null, uploadAllowedKinds: null } },
};

vi.mock("../db.js", () => ({
  prisma: {
    billingSubscription: {
      findUnique: async ({ where }: { where: { tenantId: string } }) =>
        state.subs[where.tenantId] ?? null,
    },
    tenant: { findUnique: async () => tenant },
    gallery: { findUnique: async () => gallery, findFirst: async () => gallery, findMany: async () => [gallery] },
    galleryAccess: { findUnique: async () => null },
    gallerySection: { findMany: async () => [] },
    galleryFileLink: { findMany: async () => [] },
    landingPage: { findUnique: async () => page, findMany: async () => [page] },
    landingPageGallery: { findMany: async () => [] },
    file: { findMany: async () => [] },
    uploadLink: { findUnique: async () => link },
    customerSession: {
      findUnique: async () => ({
        id: "s1",
        expiresAt: new Date(Date.now() + 60_000),
        customer: {
          id: "c1",
          tenantId: OWNER,
          email: "a@example.com",
          name: null,
          orgId: null,
          locale: null,
          status: "active",
          org: null,
          tenant,
        },
      }),
    },
    customerGrant: { findMany: async () => [] },
  },
}));
vi.mock("../services/feature-flags.js", () => ({ isFeatureEnabled: async () => true }));
vi.mock("../services/customer-galleries.js", () => ({
  listCustomerGalleries: async () => [],
  listCustomerFolders: async () => [],
}));
vi.mock("../services/branding.js", () => ({
  isTenantBranding: vi.fn(),
  resolveGalleryBranding: async () => null,
  resolvePageFaviconUrl: async () => null,
}));
vi.mock("../services/storage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/storage.js")>()),
  presignGet: async () => "https://s3.example.com/x",
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));

import { registerReadOnlyEnforcement } from "../plugins/read-only.js";
import { registerCustomerPortalRoutes } from "./customer-portal.js";
import { registerGalleryRoutes } from "./galleries.js";
import { registerLandingPagePublicRoutes } from "./landing-pages-public.js";
import { registerUploadLinkRoutes } from "./upload-links.js";

async function call(method: "GET" | "POST", url: string, payload?: object) {
  const app: FastifyInstance = Fastify();
  app.decorateRequest("tenantId", "");
  app.addHook("onRequest", async (req) => {
    // The portal has no other identity than the host's studio.
    req.tenantId = url.includes("/c/") ? OWNER : state.hostTenant;
    (req as unknown as { cookies: Record<string, string> }).cookies = { lumio_customer: "x" };
    (req as unknown as { session: unknown }).session = state.session;
  });
  await app.register(
    async (api) => {
      registerReadOnlyEnforcement(api);
      await registerGalleryRoutes(api);
      await registerLandingPagePublicRoutes(api);
      await registerUploadLinkRoutes(api);
      await registerCustomerPortalRoutes(api);
    },
    { prefix: "/api/v1" }
  );
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    ...(payload ? { payload } : {}),
  });
  await app.close();
  return res;
}

const ago = (days: number) => new Date(Date.now() - days * 86_400_000);

const READS: Array<[string, string, number]> = [
  // name, url, status while the studio is archived
  ["gallery", "/g/wedding", 503],
  ["file list", "/g/wedding/files", 401],
  ["gallery logo", "/g/wedding/assets/logo", 503],
  ["landing page", "/p/portfolio", 503],
  ["upload link", "/u/tok", 404],
  ["portal sign-in page", "/c/info", 404],
  ["portal overview", "/c/me", 401],
];
const WRITES: Array<[string, string, object]> = [
  ["gallery unlock", "/g/wedding/unlock", {}],
  ["landing page unlock", "/p/portfolio/unlock", { password: "x" }],
  ["guest upload", "/u/tok/uploads/init", {}],
];

beforeEach(() => {
  state.subs = {};
  state.hostTenant = "";
  state.session = null;
});

describe.each([
  ["a host without a studio", ""],
  ["the host of another studio", "t-other"],
])("requested on %s", (_name, host) => {
  beforeEach(() => {
    state.hostTenant = host;
  });

  it.each(READS)("%s: offline while the studio is archived", async (_n, url, status) => {
    state.subs[OWNER] = { readOnlySince: ago(90), archivedSince: ago(30) };
    expect((await call("GET", url)).statusCode).toBe(status);
  });

  it.each(READS)("%s: online for a reactivated studio with an old archive flag", async (_n, url) => {
    state.subs[OWNER] = { readOnlySince: null, archivedSince: ago(30) };
    expect((await call("GET", url)).statusCode).toBeLessThan(400);
  });

  it.each(WRITES)("%s: refused while the studio is read-only", async (_n, url, body) => {
    state.subs[OWNER] = { readOnlySince: ago(2), archivedSince: null };
    const res = await call("POST", url, body);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("read_only");
  });

  it.each(WRITES)("%s: not refused because the host's studio is read-only", async (_n, url, body) => {
    state.subs[host] = { readOnlySince: ago(2), archivedSince: null };
    expect((await call("POST", url, body)).statusCode).not.toBe(409);
  });
});

it("refuses to unlock a gallery of an archived studio", async () => {
  state.subs[OWNER] = { readOnlySince: ago(90), archivedSince: ago(30) };
  expect((await call("POST", "/g/wedding/unlock", {})).statusCode).toBe(409);
});

it("keeps the header editor of an archived studio working for the owner", async () => {
  state.subs[OWNER] = { readOnlySince: ago(90), archivedSince: ago(30) };
  state.session = { user: { id: "u1", tenantId: OWNER, role: "owner" } };
  expect((await call("GET", "/g/wedding/assets/logo")).statusCode).toBe(302);
});
