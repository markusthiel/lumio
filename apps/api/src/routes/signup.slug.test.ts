import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Public signup and the reverse takeover: a new tenant must not get a slug
 * whose <slug>.<base> is another tenant's custom domain (for example the
 * documented mueller.<base> a super admin gave to "studio-mueller"). The
 * tenant resolver gives <slug>.<base> to the slug owner, so such a slug
 * would silently take that host from the other tenant.
 */

const prisma = vi.hoisted(() => ({
  tenant: { findUnique: vi.fn(), findFirst: vi.fn() },
  user: { findFirst: vi.fn() },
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
vi.mock("../plugins/auth.js", () => ({ SESSION_COOKIE: "lumio_session" }));
vi.mock("../services/auth.js", () => ({ hashPassword: vi.fn(), createSession: vi.fn() }));
vi.mock("../services/stripe-client.js", () => ({
  getStripe: vi.fn(),
  isStripeEnabled: () => true,
}));
vi.mock("../services/turnstile.js", () => ({ verifyTurnstile: async () => true }));
vi.mock("../services/disposable-email.js", () => ({ isDisposableEmail: () => false }));
vi.mock("../services/notifier.js", () => ({
  sendWelcomeMail: vi.fn(),
  notifySuperAdminsNewTenant: vi.fn(),
}));

import { registerSignupRoutes } from "./signup.js";

/** Custom domains held by existing tenants (stored in any case). */
let customDomains: string[];
/** Existing slugs. */
let slugs: string[];

class ReachedTransaction extends Error {}

beforeEach(() => {
  urls.publicUrl = "https://app.photo-host.de";
  vi.clearAllMocks();
  customDomains = ["Mueller.lumio.example"];
  slugs = ["studio-mueller"];
  prisma.tenant.findUnique.mockImplementation(async ({ where }) =>
    slugs.includes(where.slug) ? { id: `t-${where.slug}` } : null,
  );
  prisma.tenant.findFirst.mockImplementation(async ({ where }) => {
    const wanted = String(where.customDomain?.equals ?? "").toLowerCase();
    return customDomains.some((d) => d.toLowerCase() === wanted) ? { id: "t-holder" } : null;
  });
  prisma.user.findFirst.mockResolvedValue(null);
  prisma.billingPlan.findUnique.mockResolvedValue({
    id: "plan-solo",
    stripePriceIdMonthly: "price_1",
    stripePriceIdYearly: "price_2",
  });
  prisma.$transaction.mockRejectedValue(new ReachedTransaction());
});

async function post(url: string, payload: object) {
  const app = Fastify();
  await registerSignupRoutes(app);
  await app.ready();
  const res = await app.inject({ method: "POST", url, payload });
  await app.close();
  return res;
}

const signup = {
  email: "neu@example.com",
  password: "geheim-genug",
  studioName: "Mueller",
};

describe("POST /signup slug vs. custom domains", () => {
  it("refuses a chosen slug whose <slug>.<base> is another tenant's custom domain", async () => {
    const res = await post("/signup", { ...signup, slug: "mueller" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("slug_taken");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("skips such a slug when deriving one from the studio name", async () => {
    // "mueller" is held as custom domain, "mueller-2" is free.
    await post("/signup", signup);
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    const tried = prisma.tenant.findFirst.mock.calls.map(
      (c) => c[0].where.customDomain.equals,
    );
    expect(tried).toEqual(["mueller.lumio.example", "mueller-2.lumio.example"]);
  });

  it("accepts a free slug", async () => {
    await post("/signup", { ...signup, slug: "fotostudio" });
    expect(prisma.$transaction).toHaveBeenCalledOnce();
  });
});

describe("POST /signup/check-slug", () => {
  it("reports a slug held as another tenant's custom domain as taken", async () => {
    const res = await post("/signup/check-slug", { slug: "mueller" });
    expect(res.json()).toMatchObject({ available: false, reason: "taken" });
  });

  it("reports a free slug as available", async () => {
    const res = await post("/signup/check-slug", { slug: "fotostudio" });
    expect(res.json()).toEqual({ available: true });
  });
});

describe("slugs whose subdomain is the PUBLIC_URL host", () => {
  beforeEach(() => {
    // The central host lies under the base: portal.<base>.
    urls.publicUrl = "https://portal.lumio.example";
  });

  it("refuses such a chosen slug", async () => {
    const res = await post("/signup", { ...signup, slug: "portal" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("slug_taken");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("skips it when deriving a slug", async () => {
    customDomains = [];
    await post("/signup", { ...signup, studioName: "Portal" });
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    const looked = prisma.tenant.findUnique.mock.calls.map((c) => c[0].where.slug);
    expect(looked).toEqual(["portal", "portal-2"]);
  });

  it("check-slug reports it as taken", async () => {
    const res = await post("/signup/check-slug", { slug: "portal" });
    expect(res.json()).toMatchObject({ available: false, reason: "taken" });
  });
});
