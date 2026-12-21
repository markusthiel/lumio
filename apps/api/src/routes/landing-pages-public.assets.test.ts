import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GET /p/:slug/assets/:kind redirects to a presigned URL of a page's
 * uploaded header image or logo. Storage keeps the type the uploader sent
 * with its PUT, so the signed URL must pin a type from the key.
 */

const resolvePageBySlug = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({ prisma: {} }));
vi.mock("../services/feature-flags.js", () => ({ isFeatureEnabled: async () => true }));
vi.mock("../services/landing-page-lookup.js", () => ({
  resolvePageBySlug,
  resolveDefaultPage: vi.fn(),
}));

import { registerLandingPagePublicRoutes } from "./landing-pages-public.js";

const PREFIX = "t/t1/pages/p1/assets";

function page(keys: { heroUrl?: string | null; eventLogoUrl?: string | null }) {
  resolvePageBySlug.mockResolvedValue({
    id: "p1",
    tenantId: "t1",
    slug: "home",
    access: "public",
    passwordHash: null,
    showHeaderWhenLocked: false,
    heroUrl: null,
    heroFileId: null,
    eventLogoUrl: null,
    tenant: { status: "active", displayName: null, name: "Studio" },
    ...keys,
  });
}

async function target(kind: string) {
  const app = Fastify();
  await registerLandingPagePublicRoutes(app);
  const res = await app.inject({ url: `/p/home/assets/${kind}` });
  await app.close();
  expect(res.statusCode).toBe(302);
  const url = new URL(String(res.headers.location));
  return {
    type: url.searchParams.get("response-content-type"),
    disposition: url.searchParams.get("response-content-disposition"),
  };
}

describe("GET /p/:slug/assets/:kind", () => {
  beforeEach(() => resolvePageBySlug.mockReset());

  it("serves an SVG logo typed as SVG but as an attachment", async () => {
    page({ eventLogoUrl: `${PREFIX}/logo-0123456789abcdef.svg` });
    expect(await target("logo")).toEqual({ type: "image/svg+xml", disposition: "attachment" });
  });

  it("serves a JPEG header image inline as image/jpeg", async () => {
    page({ heroUrl: `${PREFIX}/hero-0123456789abcdef.jpeg` });
    expect(await target("hero")).toEqual({ type: "image/jpeg", disposition: null });
  });
});
