import Fastify from "fastify";
import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PATCH /settings and the tenant's custom domain.
 *
 * A tenant may not claim one of the instance's own hosts (base domain, any
 * host under it, the PUBLIC_URL host); only a super admin may give a tenant
 * a host under the base. The value is checked only when it actually
 * changes, so a stored legacy value never blocks saving other settings.
 * Conflicts are found case-insensitively and always answer 409, also when
 * the unique index catches a race.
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

const billing = vi.hoisted(() => ({ enabled: false }));
const checkFeatureAvailable = vi.hoisted(() => vi.fn());

const urls = vi.hoisted(() => ({ publicUrl: "https://app.photo-host.de" }));
vi.mock("../config.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../config.js")>();
  return {
    config: {
      ...orig.config,
      get BILLING_ENABLED() {
        return billing.enabled;
      },
      LUMIO_DOMAIN_BASE: "lumio.example",
      get PUBLIC_URL() {
        return urls.publicUrl;
      },
    },
  };
});

vi.mock("../services/usage.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../services/usage.js")>();
  return { ...orig, checkFeatureAvailable };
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
    return { user: { id: "u1", role, tenantId: "t-self" } };
  });
  app.addHook("onRequest", async (req) => {
    req.tenantId = "t-self";
  });
  await registerSettingsRoutes(app);
  await app.ready();
  return app;
}

/** The calling tenant's stored custom domain. */
let storedDomain: string | null;

function uniqueViolation(target: string[]) {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: "test",
    meta: { target },
  });
}

beforeEach(() => {
  urls.publicUrl = "https://app.photo-host.de";
  billing.enabled = false;
  storedDomain = null;
  checkFeatureAvailable.mockReset().mockResolvedValue({
    ok: false,
    error: "plan_limit_reached",
  });
  tenantFindFirst.mockReset().mockResolvedValue(null);
  tenantFindUnique.mockReset().mockImplementation(async ({ where }) =>
    where.id === "t-self" ? { id: "t-self", customDomain: storedDomain } : null,
  );
  tenantUpdate.mockReset().mockImplementation(async ({ data }) => ({
    id: "t-self",
    ...data,
  }));
});

async function patch(payload: Record<string, unknown>, role = "owner") {
  const app = await buildApp(role);
  const res = await app.inject({ method: "PATCH", url: "/settings", payload });
  await app.close();
  return res;
}

describe("PATCH /settings customDomain", () => {
  it.each([
    "victim.lumio.example",
    "studio.lumio.example",
    "mueller.lumio.example",
    "lumio.example",
    "Victim.Lumio.Example",
    "app.photo-host.de",
  ])("rejects instance host %s with 400 and does not store it", async (domain) => {
    const res = await patch({ customDomain: domain });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("domain_reserved");
    expect(tenantUpdate).not.toHaveBeenCalled();
  });

  it("rejects a malformed new value with 400 invalid_custom_domain", async () => {
    const res = await patch({ customDomain: "not a domain" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_custom_domain");
    expect(tenantUpdate).not.toHaveBeenCalled();
  });

  it("stores an external domain lowercased", async () => {
    const res = await patch({ customDomain: "Fotos.Studio-Mueller.de" }, "admin");
    expect(res.statusCode).toBe(200);
    expect(tenantUpdate).toHaveBeenCalledTimes(1);
    expect(tenantUpdate.mock.calls[0][0].data.customDomain).toBe(
      "fotos.studio-mueller.de",
    );
    // The conflict check compares the normalised value and ignores case.
    expect(tenantFindFirst.mock.calls[0][0].where.customDomain).toEqual({
      equals: "fotos.studio-mueller.de",
      mode: "insensitive",
    });
  });

  it("answers 409 when another tenant holds the domain in another case", async () => {
    tenantFindFirst.mockResolvedValue({ id: "t-other" });
    const res = await patch({ customDomain: "fotos.studio-mueller.de" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("domain_taken");
    expect(tenantUpdate).not.toHaveBeenCalled();
  });

  it("answers 409, not 500, when the unique index catches a race", async () => {
    tenantUpdate.mockRejectedValue(uniqueViolation(["custom_domain"]));
    const res = await patch({ customDomain: "fotos.studio-mueller.de" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("domain_taken");
  });

  it("still allows clearing the custom domain", async () => {
    storedDomain = "fotos.studio-mueller.de";
    const res = await patch({ customDomain: null });
    expect(res.statusCode).toBe(200);
    expect(tenantUpdate.mock.calls[0][0].data.customDomain).toBeNull();
  });

  it.each([
    // given by a super admin, as documented
    "mueller.lumio.example",
    // stored before validation existed
    "fotos_alt.studio-mueller.de",
    "studio.lumio.example",
  ])("an unchanged legacy value %s does not block saving other fields", async (legacy) => {
    storedDomain = legacy;
    billing.enabled = true;
    const res = await patch({ customDomain: legacy, watermarkText: "© Müller" });
    expect(res.statusCode).toBe(200);
    const data = tenantUpdate.mock.calls[0][0].data;
    expect(data.watermarkText).toBe("© Müller");
    // Not rewritten, not checked again.
    expect(data).not.toHaveProperty("customDomain");
    expect(checkFeatureAvailable).not.toHaveBeenCalled();
    expect(tenantFindFirst).not.toHaveBeenCalled();
  });

  it("rewrites a mixed-case legacy value lowercased without checking it again", async () => {
    // Stored before 0.118.4; the resolver matches the lowercased host
    // exactly, so only the lowercased row resolves.
    storedDomain = "Mueller.Lumio.Example";
    billing.enabled = true;
    const res = await patch({ customDomain: "mueller.lumio.example" });
    expect(res.statusCode).toBe(200);
    expect(tenantUpdate.mock.calls[0][0].data.customDomain).toBe("mueller.lumio.example");
    expect(checkFeatureAvailable).not.toHaveBeenCalled();
  });

  it("keeps a mixed-case legacy value when another tenant holds the lowercase form", async () => {
    storedDomain = "Fotos.Studio-Mueller.de";
    tenantFindFirst.mockResolvedValue({ id: "t-other" });
    const res = await patch({ customDomain: "fotos.studio-mueller.de", watermarkText: "x" });
    expect(res.statusCode).toBe(200);
    expect(tenantUpdate.mock.calls[0][0].data).not.toHaveProperty("customDomain");
  });

  it("checks the plan feature only when the value changes", async () => {
    billing.enabled = true;
    const res = await patch({ customDomain: "fotos.studio-mueller.de" });
    expect(res.statusCode).toBe(402);
    expect(tenantUpdate).not.toHaveBeenCalled();
  });
});

describe("PATCH /settings slug vs. custom domains", () => {
  beforeEach(() => {
    // Another tenant holds mueller.<base> as its custom domain.
    tenantFindFirst.mockImplementation(async ({ where }) =>
      where.customDomain?.equals === "mueller.lumio.example" && where.id?.not === "t-self"
        ? { id: "t-studio-mueller" }
        : null,
    );
  });

  it("refuses a slug whose <slug>.<base> is another tenant's custom domain", async () => {
    const res = await patch({ slug: "mueller" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("slug_taken");
    expect(tenantUpdate).not.toHaveBeenCalled();
  });

  it("accepts a free slug", async () => {
    const res = await patch({ slug: "fotostudio" });
    expect(res.statusCode).toBe(200);
    expect(tenantUpdate.mock.calls[0][0].data.slug).toBe("fotostudio");
  });
});

describe("PATCH /settings slug whose subdomain is the PUBLIC_URL host", () => {
  it("is refused with 409 slug_taken", async () => {
    urls.publicUrl = "https://portal.lumio.example";
    const res = await patch({ slug: "portal" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("slug_taken");
    expect(tenantUpdate).not.toHaveBeenCalled();
  });
});
