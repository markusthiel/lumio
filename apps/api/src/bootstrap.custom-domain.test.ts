import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * At startup, custom-domain rows that are never served through the custom
 * domain (platform hosts, another tenant's <slug>.<base>) are listed once
 * in a warning, with tenant id and domain only, so the operator can clean
 * them up.
 */

const prisma = vi.hoisted(() => ({
  tenant: { findMany: vi.fn(), count: vi.fn() },
}));
const logger = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }));
const cfg = vi.hoisted(() => ({
  DEPLOYMENT_MODE: "multi",
  BILLING_ENABLED: false,
  PUBLIC_URL: "https://app.photo-host.de",
  LUMIO_DOMAIN_BASE: "lumio.example" as string | undefined,
}));

vi.mock("./db.js", () => ({ prisma }));
vi.mock("./logger.js", () => ({ logger }));
vi.mock("./config.js", () => ({ config: cfg }));

import { bootstrap } from "./bootstrap.js";

const rows = [
  { id: "t1", slug: "studio-mueller", customDomain: "mueller.lumio.example" },
  { id: "t2", slug: "attacker", customDomain: "Victim.lumio.example" },
  { id: "t3", slug: "victim", customDomain: "victim.de" },
  { id: "t4", slug: "own", customDomain: "own.lumio.example" },
  { id: "t5", slug: "plat", customDomain: "studio.lumio.example" },
  { id: "t6", slug: "pub", customDomain: "app.photo-host.de" },
];

beforeEach(() => {
  vi.clearAllMocks();
  cfg.LUMIO_DOMAIN_BASE = "lumio.example";
  cfg.DEPLOYMENT_MODE = "multi";
  prisma.tenant.count.mockResolvedValue(rows.length);
  prisma.tenant.findMany.mockImplementation(async ({ where }) => {
    if (where?.slug?.in) {
      return rows.filter((r) => where.slug.in.includes(r.slug)).map((r) => ({ slug: r.slug }));
    }
    return rows;
  });
});

describe("bootstrap: colliding custom domains", () => {
  it("warns once with id and domain of every row that is never served", async () => {
    await bootstrap();
    const warnings = logger.warn.mock.calls.filter((c) =>
      String(c[1]).includes("custom domain"),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toEqual({
      tenants: [
        { id: "t2", customDomain: "Victim.lumio.example" },
        { id: "t5", customDomain: "studio.lumio.example" },
        { id: "t6", customDomain: "app.photo-host.de" },
      ],
    });
  });

  it("stays quiet when nothing collides", async () => {
    prisma.tenant.findMany.mockImplementation(async ({ where }) =>
      where?.slug?.in ? [] : [rows[0], rows[2]],
    );
    await bootstrap();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("does not warn in single mode, where every host reaches the one tenant", async () => {
    cfg.DEPLOYMENT_MODE = "single";
    prisma.tenant.count.mockResolvedValue(1);
    prisma.tenant.findMany.mockImplementation(async ({ where }) =>
      where?.slug?.in ? [] : [{ id: "t1", slug: "default", customDomain: "app.photo-host.de" }],
    );
    await bootstrap();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("never aborts startup when the check fails", async () => {
    prisma.tenant.findMany.mockRejectedValue(new Error("db hiccup"));
    await expect(bootstrap()).resolves.toBeUndefined();
  });
});
