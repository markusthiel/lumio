import Fastify from "fastify";
import sensible from "@fastify/sensible";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Tenant resolver and custom domains.
 *
 * A custom domain may lie under the base domain (a super admin gives
 * mueller.<base> to tenant "studio-mueller", see docs/MULTI_TENANT.md), but
 * it must never win over a host that already means something else:
 *  - the base domain, the PUBLIC_URL host and the platform subdomains
 *    (studio., api., ...) are never resolved through a custom domain;
 *  - <label>.<base> belongs to the tenant whose slug is <label>, if one
 *    exists; a custom-domain row for that host only applies when no tenant
 *    has that slug.
 */

const tenantFindFirst = vi.hoisted(() => vi.fn());
const tenantFindUnique = vi.hoisted(() => vi.fn());
const getDefaultTenantId = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    user: { findUnique: vi.fn() },
    tenant: { findFirst: tenantFindFirst, findUnique: tenantFindUnique },
  },
}));
vi.mock("../config.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../config.js")>();
  return {
    config: {
      ...orig.config,
      PUBLIC_URL: "https://app.photo-host.de",
      get LUMIO_DOMAIN_BASE() {
        return process.env.LUMIO_DOMAIN_BASE;
      },
    },
  };
});
vi.mock("../services/apiToken.js", () => ({ validateApiToken: vi.fn() }));
vi.mock("../services/auth.js", () => ({ validateSession: vi.fn() }));
vi.mock("../bootstrap.js", () => ({ getDefaultTenantId }));

import authPlugin from "./auth.js";

const previousBase = process.env.LUMIO_DOMAIN_BASE;

async function resolve(host: string) {
  const app = Fastify();
  await app.register(sensible);
  await app.register(authPlugin);
  app.get("/t", async (req) => ({ tenantId: req.tenantId }));
  await app.ready();
  const res = await app.inject({ url: "/t", headers: { host } });
  await app.close();
  if (res.statusCode !== 200) throw new Error(res.body);
  return res.json().tenantId as string;
}

/** Custom-domain rows: host -> tenant id. */
let domainRows: Record<string, string>;
/** Tenants by slug. */
let slugRows: Record<string, { id: string; status: string }>;

beforeEach(() => {
  process.env.LUMIO_DOMAIN_BASE = "lumio.example";
  domainRows = {};
  slugRows = { victim: { id: "t-victim", status: "active" } };
  tenantFindFirst.mockReset().mockImplementation(async ({ where }) => {
    const id = domainRows[where.customDomain];
    return id ? { id } : null;
  });
  tenantFindUnique.mockReset().mockImplementation(
    async ({ where }) => slugRows[where.slug] ?? null,
  );
  getDefaultTenantId.mockReset().mockResolvedValue("");
});

afterAll(() => {
  if (previousBase === undefined) delete process.env.LUMIO_DOMAIN_BASE;
  else process.env.LUMIO_DOMAIN_BASE = previousBase;
});

describe("resolveTenant: slug owner vs. custom domain", () => {
  it("gives <slug>.<base> to the slug owner even if another tenant stores it", async () => {
    domainRows["victim.lumio.example"] = "t-attacker";
    expect(await resolve("victim.lumio.example")).toBe("t-victim");
  });

  it("ignores case, port and a trailing dot of the Host header", async () => {
    domainRows["victim.lumio.example"] = "t-attacker";
    expect(await resolve("Victim.Lumio.Example.:443")).toBe("t-victim");
  });

  it("keeps the host away from the row while the slug owner is suspended", async () => {
    domainRows["victim.lumio.example"] = "t-attacker";
    slugRows.victim = { id: "t-victim", status: "suspended" };
    expect(await resolve("victim.lumio.example")).toBe("");
  });

  it("resolves a documented custom domain under the base when no tenant has that slug", async () => {
    domainRows["mueller.lumio.example"] = "t-studio-mueller";
    expect(await resolve("mueller.lumio.example")).toBe("t-studio-mueller");
  });

  it("resolves a deeper host under the base through its custom-domain row", async () => {
    domainRows["fotos.mueller.lumio.example"] = "t-studio-mueller";
    expect(await resolve("fotos.mueller.lumio.example")).toBe("t-studio-mueller");
  });

  it("still resolves a real external custom domain", async () => {
    domainRows["galerie.kunde.de"] = "t-kunde";
    expect(await resolve("Galerie.Kunde.de")).toBe("t-kunde");
  });
});

describe("resolveTenant: platform hosts never resolve through a custom domain", () => {
  it.each(["www", "studio", "api", "admin", "app"])(
    "%s.<base> falls through to the fallback",
    async (label) => {
      domainRows[`${label}.lumio.example`] = "t-attacker";
      getDefaultTenantId.mockResolvedValue("t-default");
      expect(await resolve(`${label}.lumio.example`)).toBe("t-default");
      expect(tenantFindFirst).not.toHaveBeenCalled();
    },
  );

  it("the base domain itself", async () => {
    domainRows["lumio.example"] = "t-attacker";
    expect(await resolve("lumio.example")).toBe("");
    expect(tenantFindFirst).not.toHaveBeenCalled();
  });

  it("the PUBLIC_URL host", async () => {
    domainRows["app.photo-host.de"] = "t-attacker";
    getDefaultTenantId.mockResolvedValue("t-default");
    expect(await resolve("app.photo-host.de")).toBe("t-default");
    expect(tenantFindFirst).not.toHaveBeenCalled();
  });
});

describe("resolveTenant without a base domain (single-tenant setups)", () => {
  it("resolves custom domains as before; only the PUBLIC_URL host is protected", async () => {
    delete process.env.LUMIO_DOMAIN_BASE;
    domainRows["victim.lumio.example"] = "t-kunde";
    domainRows["studio.lumio.example"] = "t-kunde";
    expect(await resolve("victim.lumio.example")).toBe("t-kunde");
    expect(await resolve("studio.lumio.example")).toBe("t-kunde");
    expect(tenantFindUnique).not.toHaveBeenCalled();

    domainRows["app.photo-host.de"] = "t-kunde";
    getDefaultTenantId.mockResolvedValue("t-default");
    expect(await resolve("app.photo-host.de")).toBe("t-default");
  });
});
