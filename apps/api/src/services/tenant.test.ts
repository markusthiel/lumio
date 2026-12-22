import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * tenantPublicOrigin(): Custom Domain > Subdomain (nur Multi-Mode) >
 * PUBLIC_URL. Der Single-Mode-Fall mit gesetzter LUMIO_DOMAIN_BASE ist
 * der stille: ohne Guard wuerde jeder Galerie-Link zu default.<base>.
 */
const cfg = vi.hoisted(() => ({
  PUBLIC_URL: "https://app.example.test",
  DEPLOYMENT_MODE: "multi" as "single" | "multi",
  LUMIO_DOMAIN_BASE: undefined as string | undefined,
  BILLING_ENABLED: true,
}));

vi.mock("../config.js", () => ({ config: cfg }));

// Tenants by slug, for the "<label>.<base> belongs to the slug owner" rule.
const slugOwners = vi.hoisted(() => new Map<string, string>());
vi.mock("../db.js", () => ({
  prisma: {
    tenant: {
      findUnique: async ({ where }: { where: { slug: string } }) => {
        const id = slugOwners.get(where.slug);
        return id ? { id, slug: where.slug, status: "active" } : null;
      },
    },
  },
}));

const origin = async (tenant: { slug: string; customDomain: string | null }) =>
  (await import("./tenant.js")).tenantPublicOrigin(tenant);

describe("tenantPublicOrigin", () => {
  beforeEach(() => {
    vi.resetModules();
    cfg.PUBLIC_URL = "https://app.example.test";
    cfg.DEPLOYMENT_MODE = "multi";
    cfg.LUMIO_DOMAIN_BASE = undefined;
    slugOwners.clear();
  });

  it("uses the custom domain when the tenant has one", async () => {
    cfg.LUMIO_DOMAIN_BASE = "lumio.example";
    expect(
      await origin({ slug: "mueller", customDomain: "studio-mueller.de" })
    ).toBe("https://studio-mueller.de");
  });

  it("uses <slug>.<base> in multi mode without a custom domain", async () => {
    cfg.LUMIO_DOMAIN_BASE = "lumio.example";
    expect(await origin({ slug: "mueller", customDomain: null })).toBe(
      "https://mueller.lumio.example"
    );
  });

  it("falls back to PUBLIC_URL when neither is available", async () => {
    expect(await origin({ slug: "mueller", customDomain: null })).toBe(
      "https://app.example.test"
    );
  });

  it("ignores LUMIO_DOMAIN_BASE in single mode", async () => {
    cfg.DEPLOYMENT_MODE = "single";
    cfg.LUMIO_DOMAIN_BASE = "lumio.example";
    expect(await origin({ slug: "default", customDomain: null })).toBe(
      "https://app.example.test"
    );
  });

  it("takes the scheme from PUBLIC_URL, not NODE_ENV", async () => {
    cfg.PUBLIC_URL = "http://localhost:3000";
    cfg.LUMIO_DOMAIN_BASE = "lumio.example";
    expect(await origin({ slug: "mueller", customDomain: null })).toBe(
      "http://mueller.lumio.example"
    );
    expect(
      await origin({ slug: "mueller", customDomain: "studio-mueller.de" })
    ).toBe("http://studio-mueller.de");
  });

  it("trims and lowercases LUMIO_DOMAIN_BASE", async () => {
    cfg.LUMIO_DOMAIN_BASE = "  Lumio.Example \n";
    expect(await origin({ slug: "mueller", customDomain: null })).toBe(
      "https://mueller.lumio.example"
    );
  });

  it("uses a documented custom domain under the base", async () => {
    cfg.LUMIO_DOMAIN_BASE = "lumio.example";
    expect(
      await origin({ slug: "studio-mueller", customDomain: "mueller.lumio.example" })
    ).toBe("https://mueller.lumio.example");
  });

  it.each([
    "lumio.example",
    "studio.lumio.example",
    "API.lumio.example",
    "app.example.test",
  ])("never links to platform host %s stored as custom domain", async (domain) => {
    cfg.LUMIO_DOMAIN_BASE = "lumio.example";
    expect(await origin({ slug: "mueller", customDomain: domain })).toBe(
      "https://mueller.lumio.example"
    );
  });

  it("without a base domain only the PUBLIC_URL host is skipped", async () => {
    expect(
      await origin({ slug: "default", customDomain: "studio.lumio.example" })
    ).toBe("https://studio.lumio.example");
    expect(
      await origin({ slug: "default", customDomain: "app.example.test" })
    ).toBe("https://app.example.test");
  });

  it("never links to another tenant's <slug>.<base> stored as custom domain", async () => {
    // Legacy collision: the resolver gives victim.<base> to tenant "victim",
    // so links (which carry tokens) must stay on this tenant's own host.
    cfg.LUMIO_DOMAIN_BASE = "lumio.example";
    slugOwners.set("victim", "t-victim");
    expect(
      await origin({ slug: "attacker", customDomain: "Victim.lumio.example" })
    ).toBe("https://attacker.lumio.example");
  });

  it("uses its own <slug>.<base> stored as custom domain", async () => {
    cfg.LUMIO_DOMAIN_BASE = "lumio.example";
    slugOwners.set("mueller", "t-mueller");
    expect(
      await origin({ slug: "mueller", customDomain: "mueller.lumio.example" })
    ).toBe("https://mueller.lumio.example");
  });
});

describe("sign-in without BILLING_ENABLED", () => {
  it("lets nobody into a suspended studio, whatever the marker says", async () => {
    const { signInAccess, maySignInWhere } = await import("./tenant.js");
    const suspended = { status: "suspended", billingSuspendedAt: new Date() };
    cfg.BILLING_ENABLED = true;
    expect(signInAccess("owner", suspended)).toBe("billing_only");
    cfg.BILLING_ENABLED = false;
    expect(signInAccess("owner", suspended)).toBe("none");
    expect(maySignInWhere()).toEqual({
      tenant: { status: { in: ["active", "pending_deletion"] } },
    });
  });
});
