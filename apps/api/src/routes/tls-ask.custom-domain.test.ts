import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * /internal/tls-ask approves an on-demand certificate only for a host the
 * tenant resolver serves through a custom domain. Platform hosts (base,
 * PUBLIC_URL host, studio./api./...) and <slug>.<base> of an existing
 * tenant never are, even if a row stores them. A documented custom domain
 * under the base (mueller.<base> with no tenant "mueller") is.
 */

const billingEnabled = vi.hoisted(() => ({ value: false }));
const tenantFindFirst = vi.hoisted(() => vi.fn());
const tenantFindUnique = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: { tenant: { findFirst: tenantFindFirst, findUnique: tenantFindUnique } },
}));
vi.mock("../config.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../config.js")>();
  return {
    config: {
      ...orig.config,
      LUMIO_DOMAIN_BASE: "lumio.example",
      PUBLIC_URL: "https://app.photo-host.de",
      get BILLING_ENABLED() {
        return billingEnabled.value;
      },
    },
  };
});

import { registerTlsAskRoute } from "./tls-ask.js";

async function ask(domain: string) {
  const app = Fastify();
  await registerTlsAskRoute(app);
  await app.ready();
  const res = await app.inject({
    url: `/internal/tls-ask?domain=${encodeURIComponent(domain)}`,
  });
  await app.close();
  return res.statusCode;
}

beforeEach(() => {
  // Every custom-domain lookup "finds" a tenant: only the new checks can say no.
  tenantFindFirst.mockReset().mockResolvedValue({ id: "t1" });
  tenantFindUnique.mockReset().mockImplementation(async ({ where }) =>
    where.slug === "victim" ? { id: "t-victim" } : null,
  );
});

describe("tls-ask and custom domains", () => {
  it.each([
    "lumio.example",
    "Studio.Lumio.Example",
    "www.lumio.example",
    "api.lumio.example",
    "admin.lumio.example",
    "app.lumio.example",
    "app.photo-host.de",
  ])("refuses platform host %s without a lookup", async (domain) => {
    expect(await ask(domain)).toBe(404);
    expect(tenantFindFirst).not.toHaveBeenCalled();
  });

  it("refuses <slug>.<base> of an existing tenant when another tenant's row stores it", async () => {
    // Rows: only t-attacker holds victim.<base>.
    tenantFindFirst.mockImplementation(async ({ where }) =>
      where.id === undefined || where.id === "t-attacker" ? { id: "t-attacker" } : null,
    );
    expect(await ask("victim.lumio.example")).toBe(404);
  });

  it("approves <slug>.<base> stored by the slug owner itself as its custom domain", async () => {
    // Resolver and tenantPublicOrigin accept this; without a certificate the
    // host would lose HTTPS at the next renewal.
    tenantFindFirst.mockImplementation(async ({ where }) =>
      where.id === undefined || where.id === "t-victim" ? { id: "t-victim" } : null,
    );
    expect(await ask("victim.lumio.example")).toBe(200);
  });

  it("refuses a plain <slug>.<base> without any custom-domain row, as before", async () => {
    tenantFindFirst.mockResolvedValue(null);
    expect(await ask("victim.lumio.example")).toBe(404);
  });

  it("approves a documented custom domain under the base", async () => {
    expect(await ask("mueller.lumio.example")).toBe(200);
    expect(tenantFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { slug: "mueller" } }),
    );
  });

  it("approves a stored external custom domain", async () => {
    expect(await ask("galerie.kunde.de")).toBe(200);
    expect(tenantFindUnique).not.toHaveBeenCalled();
  });

  it("refuses an unknown domain", async () => {
    tenantFindFirst.mockResolvedValue(null);
    expect(await ask("galerie.kunde.de")).toBe(404);
  });
});

describe("tls-ask and suspended studios", () => {
  const statuses = async (billing: boolean) => {
    billingEnabled.value = billing;
    await ask("photos.example.com");
    return tenantFindFirst.mock.calls[0][0].where;
  };

  it("keeps the certificate of a studio billing suspended: its owner signs in there", async () => {
    expect((await statuses(true)).OR).toEqual([
      { status: { in: ["active", "pending_deletion"] } },
      { status: "suspended", billingSuspendedAt: { not: null } },
    ]);
  });

  it("only operational studios without billing", async () => {
    expect(await statuses(false)).toMatchObject({
      status: { in: ["active", "pending_deletion"] },
    });
  });
});
