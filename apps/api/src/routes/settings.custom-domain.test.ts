import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PATCH /settings must not let a tenant claim one of the instance's own
 * hosts (base domain, another tenant's <slug>.<base>, studio.<base>, the
 * PUBLIC_URL host) as its custom domain. The tenant resolver checks
 * custom domains before subdomains, so such a value would route those
 * hosts to the claiming tenant.
 */

const tenantFindFirst = vi.hoisted(() => vi.fn());
const tenantFindUnique = vi.hoisted(() => vi.fn());
const tenantUpdate = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    tenant: {
      findFirst: tenantFindFirst,
      findUnique: tenantFindUnique,
      update: tenantUpdate,
    },
  },
}));

vi.mock("../config.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../config.js")>();
  return {
    config: {
      ...orig.config,
      BILLING_ENABLED: false,
      LUMIO_DOMAIN_BASE: "lumio.example",
      PUBLIC_URL: "https://app.photo-host.de",
    },
  };
});

vi.mock("../services/storage.js", () => ({
  presignPut: vi.fn(),
  deleteObject: vi.fn(),
}));

import { registerSettingsRoutes } from "./settings.js";

async function buildApp(role = "owner") {
  const app = Fastify();
  app.decorateRequest("tenantId", "");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", role, tenantId: "t-attacker" } };
  });
  app.addHook("onRequest", async (req) => {
    req.tenantId = "t-attacker";
  });
  await registerSettingsRoutes(app);
  await app.ready();
  return app;
}

beforeEach(() => {
  tenantFindFirst.mockReset().mockResolvedValue(null);
  tenantFindUnique.mockReset().mockResolvedValue(null);
  tenantUpdate.mockReset().mockImplementation(async ({ data }) => ({
    id: "t-attacker",
    ...data,
  }));
});

describe("PATCH /settings customDomain", () => {
  it.each([
    "victim.lumio.example",
    "studio.lumio.example",
    "lumio.example",
    "Victim.Lumio.Example",
    "app.photo-host.de",
  ])("rejects instance host %s with 400 and does not store it", async (domain) => {
    const app = await buildApp();
    const res = await app.inject({
      method: "PATCH",
      url: "/settings",
      payload: { customDomain: domain },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("domain_reserved");
    expect(tenantUpdate).not.toHaveBeenCalled();
  });

  it("stores an external domain lowercased", async () => {
    const app = await buildApp("admin");
    const res = await app.inject({
      method: "PATCH",
      url: "/settings",
      payload: { customDomain: "Fotos.Studio-Mueller.de" },
    });
    expect(res.statusCode).toBe(200);
    expect(tenantUpdate).toHaveBeenCalledTimes(1);
    expect(tenantUpdate.mock.calls[0][0].data.customDomain).toBe(
      "fotos.studio-mueller.de",
    );
    // The conflict check must compare the same normalised value.
    expect(tenantFindFirst.mock.calls[0][0].where.customDomain).toBe(
      "fotos.studio-mueller.de",
    );
  });

  it("still allows clearing the custom domain", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "PATCH",
      url: "/settings",
      payload: { customDomain: null },
    });
    expect(res.statusCode).toBe(200);
    expect(tenantUpdate.mock.calls[0][0].data.customDomain).toBeNull();
  });
});
