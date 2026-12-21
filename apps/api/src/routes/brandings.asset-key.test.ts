import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /brandings/:id/assets/complete stores the uploaded key as logoUrl /
 * logoLightUrl / faviconUrl. Only keys of this branding's own upload prefix
 * may be stored; "../" must not climb out of it.
 */

const brandingFindFirst = vi.hoisted(() => vi.fn());
const brandingUpdate = vi.hoisted(() => vi.fn());

vi.mock("../config.js", () => ({ config: { BILLING_ENABLED: false } }));
vi.mock("../db.js", () => ({
  prisma: { branding: { findFirst: brandingFindFirst, update: brandingUpdate } },
}));
vi.mock("../services/usage.js", () => ({ checkFeatureAvailable: vi.fn() }));
vi.mock("../services/storage.js", () => ({
  presignPut: vi.fn(),
  presignGet: vi.fn().mockResolvedValue("signed"),
  deleteObject: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));

import { registerBrandingRoutes } from "./brandings.js";

const T = "11111111-2222-4333-8444-555555555555";
const B = "b1";

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", T);
  app.decorateRequest("session", null);
  app.addHook("onRequest", async (req) => {
    (req as unknown as { session: unknown }).session = { user: { id: "u1" } };
  });
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: T, role: "owner" } };
  });
  await registerBrandingRoutes(app);
  await app.ready();
  return app;
}

beforeEach(() => {
  brandingFindFirst.mockReset().mockResolvedValue({
    id: B,
    tenantId: T,
    logoUrl: null,
    logoLightUrl: null,
    faviconUrl: null,
  });
  brandingUpdate.mockReset().mockImplementation(async ({ data }) => ({
    id: B,
    logoUrl: null,
    logoLightUrl: null,
    faviconUrl: null,
    ...data,
  }));
});

describe("POST /brandings/:id/assets/complete", () => {
  it("refuses a key that climbs out of the branding prefix", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: `/brandings/${B}/assets/complete`,
      payload: {
        kind: "logo",
        key: `t/${T}/brand/${B}/../../../99999999-2222-4333-8444-555555555555/g/g1/orig/a.jpg`,
      },
    });
    expect(res.statusCode).toBe(403);
    expect(brandingUpdate).not.toHaveBeenCalled();
    await app.close();
  });

  it("stores a key of this branding's own prefix", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: `/brandings/${B}/assets/complete`,
      payload: { kind: "logo", key: `t/${T}/brand/${B}/logo.png` },
    });
    expect(res.statusCode).toBe(200);
    expect(brandingUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: { logoUrl: `t/${T}/brand/${B}/logo.png` } })
    );
    await app.close();
  });
});
