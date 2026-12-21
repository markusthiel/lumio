import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /brandings/:id/assets/complete stores the uploaded key as logoUrl /
 * logoLightUrl / faviconUrl. Only keys of this branding's own upload prefix
 * may be stored; "../" must not climb out of it.
 */

const brandingFindFirst = vi.hoisted(() => vi.fn());
const brandingUpdate = vi.hoisted(() => vi.fn());
const brandingDelete = vi.hoisted(() => vi.fn());
const presignGet = vi.hoisted(() => vi.fn());
const deleteObject = vi.hoisted(() => vi.fn());

vi.mock("../config.js", () => ({ config: { BILLING_ENABLED: false } }));
vi.mock("../db.js", () => ({
  prisma: {
    branding: { findFirst: brandingFindFirst, update: brandingUpdate, delete: brandingDelete },
    tenant: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
  },
}));
vi.mock("../services/usage.js", () => ({ checkFeatureAvailable: vi.fn() }));
vi.mock("../services/storage.js", () => ({
  presignPut: vi.fn(),
  presignGet,
  deleteObject,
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
  presignGet.mockReset().mockImplementation(async ({ key }: { key: string }) => `signed:${key}`);
  deleteObject.mockReset().mockResolvedValue(undefined);
  brandingDelete.mockReset().mockResolvedValue({ id: B });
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

const OWN_KEY = `t/${T}/brand/${B}/logo.png`;
const FOREIGN_KEY = "t/99999999-2222-4333-8444-555555555555/g/g1/orig/secret.jpg";
const EXTERNAL_URL = "https://evil.example/track.png";

function storedBranding(value: string | null) {
  return { id: B, tenantId: T, name: "Brand", logoUrl: value, logoLightUrl: value, faviconUrl: value };
}

describe("branding assets with an unservable stored value", () => {
  for (const [label, value] of [
    ["a stored URL", EXTERNAL_URL],
    ["another tenant's key", FOREIGN_KEY],
  ] as const) {
    it(`GET /brandings/:id returns null for ${label} without presigning`, async () => {
      brandingFindFirst.mockResolvedValue(storedBranding(value));
      const app = await buildApp();
      const res = await app.inject({ method: "GET", url: `/brandings/${B}` });
      expect(res.statusCode).toBe(200);
      const b = res.json().branding;
      expect(b.logoUrl).toBeNull();
      expect(b.logoLightUrl).toBeNull();
      expect(b.faviconUrl).toBeNull();
      expect(presignGet).not.toHaveBeenCalled();
      await app.close();
    });

    it(`DELETE /brandings/:id does not delete ${label}`, async () => {
      brandingFindFirst.mockResolvedValue(storedBranding(value));
      const app = await buildApp();
      const res = await app.inject({ method: "DELETE", url: `/brandings/${B}` });
      expect(res.statusCode).toBe(204);
      expect(brandingDelete).toHaveBeenCalled();
      expect(deleteObject).not.toHaveBeenCalled();
      await app.close();
    });

    it(`replacing an asset does not delete ${label}`, async () => {
      brandingFindFirst.mockResolvedValue(storedBranding(value));
      const app = await buildApp();
      const res = await app.inject({
        method: "POST",
        url: `/brandings/${B}/assets/complete`,
        payload: { kind: "logo", key: OWN_KEY },
      });
      expect(res.statusCode).toBe(200);
      expect(deleteObject).not.toHaveBeenCalled();
      await app.close();
    });

    it(`removing an asset does not delete ${label}`, async () => {
      brandingFindFirst.mockResolvedValue(storedBranding(value));
      const app = await buildApp();
      const res = await app.inject({ method: "DELETE", url: `/brandings/${B}/assets/favicon` });
      expect(res.statusCode).toBe(200);
      expect(brandingUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ data: { faviconUrl: null } })
      );
      expect(deleteObject).not.toHaveBeenCalled();
      await app.close();
    });
  }

  it("still presigns and deletes the tenant's own keys", async () => {
    brandingFindFirst.mockResolvedValue(storedBranding(OWN_KEY));
    const app = await buildApp();
    const get = await app.inject({ method: "GET", url: `/brandings/${B}` });
    expect(get.json().branding.logoUrl).toBe(`signed:${OWN_KEY}`);
    const del = await app.inject({ method: "DELETE", url: `/brandings/${B}` });
    expect(del.statusCode).toBe(204);
    expect(deleteObject).toHaveBeenCalledTimes(3);
    for (const call of deleteObject.mock.calls) expect(call[0]).toBe(OWN_KEY);
    await app.close();
  });
});
