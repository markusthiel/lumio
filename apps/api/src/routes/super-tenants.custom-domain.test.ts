import Fastify from "fastify";
import sensible from "@fastify/sensible";
import { Prisma } from "@prisma/client";
import { ZodError } from "zod";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Super-admin create/update and the tenant's custom domain.
 *
 * A super admin may give a tenant a host under the base domain (documented
 * "nice subdomain" mueller.<base>), but never a platform host (base,
 * PUBLIC_URL host, studio./api./...) and never <slug>.<base> of another
 * existing tenant. The value is only checked when it changes, so a tenant
 * with a legacy value can still be saved. Conflicts are found
 * case-insensitively and always answer 409, also on a unique-index race.
 */

interface Row {
  id: string;
  slug: string;
  customDomain: string | null;
  status: string;
}

const db = vi.hoisted(() => ({ rows: [] as Row[] }));

function matches(row: Row, where: Record<string, any>): boolean {
  for (const [key, cond] of Object.entries(where)) {
    const value = (row as any)[key];
    if (cond && typeof cond === "object") {
      if ("not" in cond && value === cond.not) return false;
      if ("equals" in cond) {
        const a = cond.mode === "insensitive" ? String(value ?? "").toLowerCase() : value;
        const b = cond.mode === "insensitive" ? String(cond.equals).toLowerCase() : cond.equals;
        if (value === null || a !== b) return false;
      }
    } else if (value !== cond) return false;
  }
  return true;
}

const prisma = vi.hoisted(() => ({
  tenant: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
  },
  billingPlan: { findUnique: vi.fn() },
  $transaction: vi.fn(),
}));

vi.mock("../db.js", () => ({ prisma }));
const urls = vi.hoisted(() => ({ publicUrl: "https://app.photo-host.de" }));
vi.mock("../config.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../config.js")>();
  return {
    config: {
      ...orig.config,
      LUMIO_DOMAIN_BASE: "lumio.example",
      get PUBLIC_URL() {
        return urls.publicUrl;
      },
    },
  };
});
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/mail.js", () => ({ sendMail: vi.fn(), tmplOwnerSetup: () => ({}) }));
vi.mock("../services/storage.js", () => ({}));
vi.mock("../services/stripe-service.js", () => ({}));
vi.mock("../services/queue.js", () => ({ Queues: {} }));
vi.mock("../services/export-service.js", () => ({}));

import { registerSuperTenantRoutes } from "./super-tenants.js";

async function buildApp() {
  const app = Fastify();
  await app.register(sensible);
  app.decorateRequest("requireSuperAdmin", function () {
    return { admin: { id: "sa1", email: "sa@x.de", displayName: "SA" } };
  });
  // Same mapping as server.ts for the cases used here.
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: "validation_failed" });
    return reply.status(err.statusCode ?? 500).send({ error: "internal_error" });
  });
  await registerSuperTenantRoutes(app);
  await app.ready();
  return app;
}

async function call(method: "POST" | "PATCH", url: string, payload: object) {
  const app = await buildApp();
  const res = await app.inject({ method, url, payload });
  await app.close();
  return res;
}

const createBody = {
  slug: "neu",
  name: "Studio Müller",
  ownerEmail: "max@example.com",
  ownerName: "Max",
};

/** Marks that the create route got past validation into the transaction. */
class ReachedTransaction extends Error {}

function uniqueViolation(target: string[]) {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: "test",
    meta: { target },
  });
}

beforeEach(() => {
  urls.publicUrl = "https://app.photo-host.de";
  vi.clearAllMocks();
  db.rows = [
    { id: "t1", slug: "studio-mueller", customDomain: null, status: "active" },
    { id: "t-victim", slug: "victim", customDomain: null, status: "active" },
    { id: "t-legacy", slug: "legacy", customDomain: "Galerie.Kunde.DE", status: "active" },
  ];
  prisma.tenant.findUnique.mockImplementation(
    async ({ where }) => db.rows.find((r) => matches(r, where)) ?? null,
  );
  prisma.tenant.findFirst.mockImplementation(
    async ({ where }) => db.rows.find((r) => matches(r, where)) ?? null,
  );
  prisma.tenant.update.mockImplementation(async ({ data }) => ({ id: "t1", ...data }));
  prisma.$transaction.mockRejectedValue(new ReachedTransaction());
});

describe("POST /super/tenants customDomain", () => {
  it.each([
    "lumio.example",
    "Studio.Lumio.Example",
    "www.lumio.example",
    "api.lumio.example",
    "admin.lumio.example",
    "app.lumio.example",
    "app.photo-host.de",
  ])("refuses platform host %s with 400 domain_reserved", async (customDomain) => {
    const res = await call("POST", "/super/tenants", { ...createBody, customDomain });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("domain_reserved");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("refuses another tenant's <slug>.<base> with 409 domain_taken", async () => {
    const res = await call("POST", "/super/tenants", {
      ...createBody,
      slug: "neu",
      customDomain: "Victim.lumio.example",
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("domain_taken");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("accepts a documented custom domain under the base", async () => {
    const res = await call("POST", "/super/tenants", {
      ...createBody,
      slug: "neu",
      customDomain: "Mueller.lumio.example",
    });
    // Validation passed; the mocked transaction stops the request.
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(500);
  });

  it("returns the stored, normalised value", async () => {
    prisma.$transaction.mockResolvedValue({
      tenantId: "t-new",
      tenantName: "Studio Müller",
      userId: "u-new",
      userEmail: "max@example.com",
      userName: "Max",
      tokenPlain: "token",
    });
    const res = await call("POST", "/super/tenants", {
      ...createBody,
      customDomain: " Mueller.Lumio.Example. ",
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().tenant.customDomain).toBe("mueller.lumio.example");
  });

  it("refuses a value that is not a host name", async () => {
    const res = await call("POST", "/super/tenants", {
      ...createBody,
      customDomain: "https://foo.de/x",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_custom_domain");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("answers 409 for a domain another tenant holds in another case", async () => {
    const res = await call("POST", "/super/tenants", {
      ...createBody,
      slug: "neu",
      customDomain: "  galerie.kunde.de ",
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("domain_taken");
  });

  it("answers 409, not 500, when the unique index catches a race", async () => {
    prisma.$transaction.mockRejectedValue(uniqueViolation(["custom_domain"]));
    const res = await call("POST", "/super/tenants", {
      ...createBody,
      slug: "neu",
      customDomain: "fotos.kunde.de",
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("domain_taken");
  });
});

describe("PATCH /super/tenants/:id customDomain", () => {
  it.each(["lumio.example", "STUDIO.lumio.example", "app.photo-host.de"])(
    "refuses platform host %s with 400 domain_reserved",
    async (customDomain) => {
      const res = await call("PATCH", "/super/tenants/t1", { customDomain });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe("domain_reserved");
      expect(prisma.tenant.update).not.toHaveBeenCalled();
    },
  );

  it("refuses another tenant's <slug>.<base> with 409 domain_taken", async () => {
    const res = await call("PATCH", "/super/tenants/t1", {
      customDomain: "victim.lumio.example",
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("domain_taken");
    expect(prisma.tenant.update).not.toHaveBeenCalled();
  });

  it("stores a documented custom domain under the base, lowercased", async () => {
    const res = await call("PATCH", "/super/tenants/t1", {
      customDomain: " Mueller.Lumio.Example ",
    });
    expect(res.statusCode).toBe(200);
    expect(prisma.tenant.update.mock.calls[0][0].data.customDomain).toBe(
      "mueller.lumio.example",
    );
  });

  it("treats an empty string as clearing the domain", async () => {
    db.rows[0].customDomain = "fotos.kunde.de";
    const res = await call("PATCH", "/super/tenants/t1", { customDomain: "" });
    expect(res.statusCode).toBe(200);
    expect(prisma.tenant.update.mock.calls[0][0].data.customDomain).toBeNull();
  });

  it("refuses a value that is not a host name", async () => {
    const res = await call("PATCH", "/super/tenants/t1", { customDomain: "foo bar" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_custom_domain");
    expect(prisma.tenant.update).not.toHaveBeenCalled();
  });

  it.each(["studio.lumio.example", "alt_domain.kunde.de", "victim.lumio.example"])(
    "an unchanged legacy value %s does not block saving the name",
    async (legacy) => {
      db.rows[0].customDomain = legacy;
      // The form sends every field on each save.
      const res = await call("PATCH", "/super/tenants/t1", {
        slug: "studio-mueller",
        name: "Neuer Name",
        displayName: null,
        customDomain: legacy,
      });
      expect(res.statusCode).toBe(200);
      const data = prisma.tenant.update.mock.calls[0][0].data;
      expect(data.name).toBe("Neuer Name");
      expect(data).not.toHaveProperty("customDomain");
    },
  );

  it("rewrites a mixed-case legacy value lowercased", async () => {
    const res = await call("PATCH", "/super/tenants/t-legacy", {
      name: "Legacy",
      customDomain: "Galerie.Kunde.DE",
    });
    expect(res.statusCode).toBe(200);
    expect(prisma.tenant.update.mock.calls[0][0].data.customDomain).toBe("galerie.kunde.de");
  });

  it("a case-only change of a legacy value is not written while another row holds the lowercase form", async () => {
    // Two legacy rows differing only in case: saving t-legacy lowercased
    // must not hit the unique index (500) nor be refused.
    db.rows.push({ id: "t-dup", slug: "dup", customDomain: "galerie.kunde.de", status: "active" });
    const res = await call("PATCH", "/super/tenants/t-legacy", {
      name: "Legacy",
      customDomain: "galerie.kunde.de",
    });
    expect(res.statusCode).toBe(200);
    expect(prisma.tenant.update.mock.calls[0][0].data).not.toHaveProperty("customDomain");
  });

  it("answers 409 for a domain another tenant holds in another case", async () => {
    const res = await call("PATCH", "/super/tenants/t1", {
      customDomain: "galerie.kunde.de",
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("domain_taken");
    expect(prisma.tenant.update).not.toHaveBeenCalled();
  });

  it("answers 409, not 500, when the unique index catches a race", async () => {
    prisma.tenant.update.mockRejectedValue(uniqueViolation(["custom_domain"]));
    const res = await call("PATCH", "/super/tenants/t1", {
      customDomain: "fotos.kunde.de",
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("domain_taken");
  });
});

describe("super-admin slugs vs. custom domains", () => {
  beforeEach(() => {
    // Documented setup: tenant "studio-mueller" (t1) holds mueller.<base>.
    db.rows[0].customDomain = "Mueller.lumio.example";
  });

  it("refuses to create a tenant whose <slug>.<base> is another tenant's custom domain", async () => {
    const res = await call("POST", "/super/tenants", { ...createBody, slug: "mueller" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("slug_taken");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("refuses to rename a tenant to such a slug", async () => {
    const res = await call("PATCH", "/super/tenants/t-victim", { slug: "mueller" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("slug_taken");
    expect(prisma.tenant.update).not.toHaveBeenCalled();
  });

  it("lets the holder take the slug of its own custom domain", async () => {
    const res = await call("PATCH", "/super/tenants/t1", { slug: "mueller" });
    expect(res.statusCode).toBe(200);
    expect(prisma.tenant.update.mock.calls[0][0].data.slug).toBe("mueller");
  });

  it("answers 409 slug_taken, not 500, when the unique index catches a slug race", async () => {
    prisma.tenant.update.mockRejectedValue(uniqueViolation(["slug"]));
    const res = await call("PATCH", "/super/tenants/t-victim", { slug: "frei" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("slug_taken");
  });
});

describe("super-admin slugs whose subdomain is the PUBLIC_URL host", () => {
  beforeEach(() => {
    urls.publicUrl = "https://portal.lumio.example";
  });

  it("refuses to create such a tenant", async () => {
    const res = await call("POST", "/super/tenants", { ...createBody, slug: "portal" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("slug_taken");
  });

  it("refuses to rename a tenant to such a slug", async () => {
    const res = await call("PATCH", "/super/tenants/t1", { slug: "portal" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("slug_taken");
    expect(prisma.tenant.update).not.toHaveBeenCalled();
  });
});
