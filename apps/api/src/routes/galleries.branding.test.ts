import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A gallery's brandingId decides which branding profile (name, colours,
 * intro/footer texts, customCss, logos) the public gallery shows. It must
 * only ever name a branding of the caller's own tenant, otherwise a studio
 * that knows another tenant's branding UUID can show that tenant's branding.
 */

const galleryFindFirst = vi.hoisted(() => vi.fn());
const galleryFindUnique = vi.hoisted(() => vi.fn());
const galleryCreate = vi.hoisted(() => vi.fn());
const galleryUpdate = vi.hoisted(() => vi.fn());
const brandingFindFirst = vi.hoisted(() => vi.fn());
const templateFindFirst = vi.hoisted(() => vi.fn());

vi.mock("../config.js", () => ({
  config: {
    DEPLOYMENT_MODE: "single",
    PUBLIC_URL: "http://localhost:3000",
    BILLING_ENABLED: false,
  },
}));
vi.mock("../db.js", () => ({
  prisma: {
    gallery: {
      findFirst: galleryFindFirst,
      findUnique: galleryFindUnique,
      create: galleryCreate,
      update: galleryUpdate,
    },
    branding: { findFirst: brandingFindFirst },
    galleryTemplate: { findFirst: templateFindFirst },
  },
}));
vi.mock("../services/gallery-lookup.js", () => ({ resolveGalleryBySlug: vi.fn() }));
vi.mock("../services/storage.js", () => ({
  presignGet: vi.fn(),
  presignPut: vi.fn(),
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
const OWN_BRANDING = "aaaaaaaa-2222-4333-8444-555555555555";
const FOREIGN_BRANDING = "bbbbbbbb-2222-4333-8444-555555555555";
const TEMPLATE = "cccccccc-2222-4333-8444-555555555555";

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
  galleryFindUnique.mockReset().mockResolvedValue(null);
  galleryCreate.mockReset().mockResolvedValue({ id: G, slug: "wedding", mode: "collaboration" });
  galleryUpdate.mockReset().mockResolvedValue({ id: G, slug: "wedding" });
  templateFindFirst.mockReset().mockResolvedValue(null);
  // The mock only knows the own tenant's branding, and only when the query
  // is scoped to the caller's tenant.
  brandingFindFirst.mockReset().mockImplementation(async (args: {
    where: { id?: string; tenantId?: string };
  }) =>
    args.where.id === OWN_BRANDING && args.where.tenantId === T
      ? { id: OWN_BRANDING }
      : null
  );
});

describe("POST /galleries brandingId", () => {
  it("rejects a branding of another tenant", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/galleries",
      payload: { title: "Wedding", brandingId: FOREIGN_BRANDING },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("bad_branding");
    expect(galleryCreate).not.toHaveBeenCalled();
    await app.close();
  });

  it("rejects a foreign branding inherited from a template", async () => {
    templateFindFirst.mockResolvedValue({
      id: TEMPLATE,
      tenantId: T,
      brandingId: FOREIGN_BRANDING,
    });
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/galleries",
      payload: { title: "Wedding", templateId: TEMPLATE },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("bad_branding");
    expect(galleryCreate).not.toHaveBeenCalled();
    await app.close();
  });

  it("accepts the tenant's own branding", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/galleries",
      payload: { title: "Wedding", brandingId: OWN_BRANDING },
    });
    expect(res.statusCode).toBe(201);
    expect(galleryCreate.mock.calls[0][0].data.brandingId).toBe(OWN_BRANDING);
    await app.close();
  });
});

describe("PATCH /galleries/:id brandingId", () => {
  it("rejects a branding of another tenant", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "PATCH",
      url: `/galleries/${G}`,
      payload: { brandingId: FOREIGN_BRANDING },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("bad_branding");
    expect(galleryUpdate).not.toHaveBeenCalled();
    await app.close();
  });

  it("accepts the tenant's own branding and null", async () => {
    const app = await buildApp();
    let res = await app.inject({
      method: "PATCH",
      url: `/galleries/${G}`,
      payload: { brandingId: OWN_BRANDING },
    });
    expect(res.statusCode).toBe(200);
    expect(galleryUpdate.mock.calls[0][0].data.brandingId).toBe(OWN_BRANDING);

    res = await app.inject({
      method: "PATCH",
      url: `/galleries/${G}`,
      payload: { brandingId: null },
    });
    expect(res.statusCode).toBe(200);
    expect(galleryUpdate.mock.calls[1][0].data.brandingId).toBeNull();
    await app.close();
  });
});
