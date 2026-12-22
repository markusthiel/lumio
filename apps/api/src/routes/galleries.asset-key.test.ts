import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * heroUrl / eventLogoUrl / slideshowAudioUrl hold storage keys that the
 * public route GET /g/:slug/assets/:kind presigns. They must only ever point
 * at this gallery's own uploaded assets, otherwise a studio could store any
 * key of the bucket (another tenant's originals, say) and have it served.
 */

const galleryFindFirst = vi.hoisted(() => vi.fn());
const galleryUpdate = vi.hoisted(() => vi.fn());
const resolveGalleryBySlug = vi.hoisted(() => vi.fn());
const presignGet = vi.hoisted(() => vi.fn());
const tenantFindUnique = vi.hoisted(() => vi.fn());
const sectionFindMany = vi.hoisted(() => vi.fn());
const resolveGalleryBranding = vi.hoisted(() => vi.fn());

vi.mock("../config.js", () => ({
  config: { DEPLOYMENT_MODE: "single", PUBLIC_URL: "http://localhost:3000" },
}));
vi.mock("../db.js", () => ({
  prisma: {
    gallery: { findFirst: galleryFindFirst, update: galleryUpdate },
    tenant: { findUnique: tenantFindUnique },
    gallerySection: { findMany: sectionFindMany },
  },
}));
// Only the branding lookup is mocked; the favicon composition runs for real.
vi.mock("../services/branding.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/branding.js")>()),
  resolveGalleryBranding,
}));
vi.mock("../services/customer-auth.js", () => ({
  customerGalleryAccess: vi.fn().mockResolvedValue(null),
  customerStillHasAccess: vi.fn().mockResolvedValue(false),
}));
vi.mock("../services/gallery-lookup.js", () => ({ resolveGalleryBySlug }));
vi.mock("../services/storage.js", () => ({
  presignGet,
  presignPut: vi.fn(),
  headObject: vi.fn(async () => ({ sizeBytes: BigInt(1000) })),
  deleteObject: vi.fn(),
  getObjectStream: vi.fn(),
}));
vi.mock("../services/tenant.js", () => ({ isTenantPubliclyVisible: () => true }));
vi.mock("../logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../services/queue.js", () => ({ enqueue: vi.fn(), Queues: {} }));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/webhooks.js", () => ({ publishEvent: vi.fn() }));

import { registerGalleryRoutes } from "./galleries.js";

const T = "t1";
const G = "11111111-2222-4333-8444-555555555555";
const OWN_KEY = `t/${T}/galleries/${G}/assets/logo-0123456789abcdef.png`;
const FOREIGN_KEY = `t/other-tenant/g/22222222-2222-4333-8444-555555555555/orig/secret.jpg`;
const EXTERNAL_URL = "https://evil.example/track.png";

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", T);
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: T, role: "owner" } };
  });
  await registerGalleryRoutes(app);
  await app.ready();
  return app;
}

beforeEach(() => {
  galleryFindFirst.mockReset().mockResolvedValue({
    id: G,
    tenantId: T,
    slug: "wedding",
    watermarkEnabled: false,
    status: "draft",
    downloadEnabled: true,
    downloadOriginalsEnabled: true,
    downloadWebEnabled: true,
  });
  galleryUpdate.mockReset().mockResolvedValue({ id: G, slug: "wedding" });
  resolveGalleryBySlug.mockReset();
  presignGet.mockReset().mockResolvedValue("https://s3.example/presigned");
  tenantFindUnique.mockReset().mockResolvedValue({ displayName: "Studio", name: "Studio" });
  sectionFindMany.mockReset().mockResolvedValue([]);
  resolveGalleryBranding.mockReset().mockResolvedValue(null);
});

describe("PATCH /galleries/:id asset keys", () => {
  for (const field of ["heroUrl", "eventLogoUrl", "slideshowAudioUrl"] as const) {
    it(`rejects a ${field} outside this gallery's asset prefix`, async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: "PATCH",
        url: `/galleries/${G}`,
        payload: { [field]: FOREIGN_KEY },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe("invalid_asset_key");
      expect(galleryUpdate).not.toHaveBeenCalled();
      await app.close();
    });
  }

  for (const field of ["heroUrl", "eventLogoUrl", "slideshowAudioUrl"] as const) {
    it(`rejects an external URL as ${field}`, async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: "PATCH",
        url: `/galleries/${G}`,
        payload: { [field]: EXTERNAL_URL },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe("invalid_asset_key");
      expect(galleryUpdate).not.toHaveBeenCalled();
      await app.close();
    });
  }

  it("accepts the gallery's own uploaded key and null", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "PATCH",
      url: `/galleries/${G}`,
      payload: { eventLogoUrl: OWN_KEY, heroUrl: null },
    });
    expect(res.statusCode).not.toBe(400);
    expect(galleryUpdate).toHaveBeenCalledTimes(1);
    expect(galleryUpdate.mock.calls[0][0].data).toMatchObject({
      eventLogoUrl: OWN_KEY,
      heroUrl: null,
    });
    await app.close();
  });
});

describe("GET /g/:slug/assets/:kind", () => {
  function liveGallery(eventLogoUrl: string) {
    return {
      id: G,
      tenantId: T,
      status: "live",
      eventLogoUrl,
      eventLogoSize: "medium",
      heroUrl: null,
      slideshowAudioUrl: null,
      tenant: { status: "active" },
    };
  }

  it("does not presign a stored key outside the gallery's asset prefix", async () => {
    resolveGalleryBySlug.mockResolvedValue(liveGallery(FOREIGN_KEY));
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/g/wedding/assets/logo" });
    expect(res.statusCode).toBe(404);
    expect(presignGet).not.toHaveBeenCalled();
    await app.close();
  });

  it("does not redirect to an external URL stored before PATCH refused them", async () => {
    resolveGalleryBySlug.mockResolvedValue(liveGallery(EXTERNAL_URL));
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/g/wedding/assets/logo" });
    expect(res.statusCode).toBe(404);
    expect(res.headers.location).toBeUndefined();
    expect(presignGet).not.toHaveBeenCalled();
    await app.close();
  });

  it("still serves the gallery's own asset", async () => {
    resolveGalleryBySlug.mockResolvedValue(liveGallery(OWN_KEY));
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/g/wedding/assets/logo" });
    expect(res.statusCode).toBe(302);
    expect(presignGet).toHaveBeenCalledWith(expect.objectContaining({ key: OWN_KEY }));
    await app.close();
  });
});

describe("GET /g/:slug (public gallery meta)", () => {
  function liveGallery(value: string) {
    return {
      id: G,
      tenantId: T,
      slug: "wedding",
      title: "Wedding",
      status: "live",
      publicAccess: true,
      passwordHash: null,
      expiresAt: null,
      brandingId: null,
      heroFileId: null,
      heroUrl: value,
      eventLogoUrl: value,
      eventLogoSize: "medium",
      slideshowAudioUrl: value,
      tenant: { status: "active" },
    };
  }

  for (const [label, value] of [
    ["an external URL", EXTERNAL_URL],
    ["a key outside the gallery's asset prefix", FOREIGN_KEY],
  ] as const) {
    it(`treats ${label} in the asset fields as no asset`, async () => {
      resolveGalleryBySlug.mockResolvedValue(liveGallery(value));
      const app = await buildApp();
      const res = await app.inject({ method: "GET", url: "/g/wedding" });
      expect(res.statusCode).toBe(200);
      const body = JSON.stringify(res.json());
      expect(body).not.toContain("evil.example");
      expect(body).not.toContain("other-tenant");
      expect(body).not.toContain("/assets/hero");
      expect(body).not.toContain("/assets/logo");
      expect(body).not.toContain("/assets/audio");
      expect(presignGet).not.toHaveBeenCalled();
      await app.close();
    });
  }

  it("links the gallery's own assets through the asset route", async () => {
    resolveGalleryBySlug.mockResolvedValue(liveGallery(OWN_KEY));
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/g/wedding" });
    expect(res.statusCode).toBe(200);
    const body = JSON.stringify(res.json());
    expect(body).toContain("/api/v1/g/wedding/assets/hero?v=");
    expect(body).toContain("/api/v1/g/wedding/assets/logo?v=");
    expect(body).toContain("/api/v1/g/wedding/assets/audio?v=");
    expect(body).not.toContain(OWN_KEY);
    await app.close();
  });
});

describe("GET /g/:slug favicon", () => {
  const liveGallery = {
    id: G,
    tenantId: T,
    slug: "wedding",
    title: "Wedding",
    status: "live",
    publicAccess: true,
    passwordHash: null,
    expiresAt: null,
    brandingId: "b1",
    heroFileId: null,
    heroUrl: null,
    eventLogoUrl: null,
    eventLogoSize: "medium",
    slideshowAudioUrl: null,
    tenant: { status: "active" },
  };
  // What resolveGalleryBranding returns: favicon already presigned.
  const BRANDING_FAVICON = "https://s3.example/presigned-brand-favicon";

  it("uses the resolved branding profile's favicon", async () => {
    resolveGalleryBranding.mockResolvedValue({ id: "b1", faviconUrl: BRANDING_FAVICON });
    resolveGalleryBySlug.mockResolvedValue(liveGallery);
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/g/wedding" });
    expect(res.statusCode).toBe(200);
    expect(res.json().gallery.faviconUrl).toBe(BRANDING_FAVICON);
    await app.close();
  });

  it("falls back to the studio favicon when there is no branding profile", async () => {
    const key = `t/${T}/appearance/studioFavicon.png`;
    tenantFindUnique.mockResolvedValue({
      displayName: "Studio",
      name: "Studio",
      studioFaviconKey: key,
    });
    resolveGalleryBySlug.mockResolvedValue(liveGallery);
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/g/wedding" });
    expect(res.statusCode).toBe(200);
    expect(res.json().gallery.faviconUrl).toBe("https://s3.example/presigned");
    expect(presignGet).toHaveBeenCalledWith(expect.objectContaining({ key }));
    await app.close();
  });
});
