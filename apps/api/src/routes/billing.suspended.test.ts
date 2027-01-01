import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What the owner of a suspended studio can do on the billing page must not
 * lift the suspension without a payment, and must not charge twice.
 *
 * Changing the plan of an existing subscription charges nothing at once: the
 * difference goes on an invoice, and a cheaper plan even gives a credit that
 * can settle it. So the open invoice is paid in the Stripe portal, which
 * offers no plan change either, or a new plan is bought once the
 * subscription is over.
 */

const m = vi.hoisted(() => ({
  sub: null as object | null,
  inStripe: [] as object[],
  configurations: [] as { id: string; metadata: Record<string, string> }[],
  update: vi.fn(),
  checkout: vi.fn(),
  portal: vi.fn(),
  configCreate: vi.fn(),
  configUpdate: vi.fn(),
}));
vi.mock("../db.js", () => ({
  prisma: {
    billingPlan: { findUnique: async () => ({ stripePriceIdMonthly: "price_m" }) },
    billingSubscription: { findUnique: async () => m.sub },
    tenant: {
      findUnique: async () => ({ id: "t1", customDomain: null, stripeCustomerId: "cus_1" }),
    },
  },
}));
vi.mock("../services/stripe-client.js", () => ({
  isStripeEnabled: () => true,
  getStripe: () => ({
    subscriptions: {
      update: m.update,
      retrieve: async () => ({ status: "active", latest_invoice: null }),
      list: async function* (params: object) {
        expect(params).toMatchObject({ customer: "cus_1", status: "all" });
        yield* m.inStripe;
      },
    },
    checkout: { sessions: { create: m.checkout } },
    billingPortal: {
      sessions: { create: m.portal },
      configurations: {
        list: async function* () {
          yield* m.configurations;
        },
        create: m.configCreate,
        update: m.configUpdate,
      },
    },
  }),
}));
vi.mock("../services/billing-archive.js", () => ({}));
vi.mock("../services/queue.js", () => ({}));
vi.mock("../services/usage.js", () => ({}));

import { registerBillingRoutes } from "./billing.js";

async function post(url: string, billingOnly: boolean, payload: object = {}) {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireOwner", (() => ({ user: { id: "u1" }, billingOnly })) as never);
  await registerBillingRoutes(app);
  const res = await app.inject({ method: "POST", url, payload });
  await app.close();
  return res;
}
const choosePlan = (billingOnly: boolean) =>
  post("/billing/subscription", billingOnly, { plan: "start" });
const openPortal = (billingOnly: boolean) => post("/billing/portal", billingOnly);
const stored = (status: string) => ({
  stripeSubscriptionId: "sub_1",
  stripePlanItemId: "si_1",
  billingInterval: "monthly",
  plan: { slug: "start" },
  status,
});
const inStripe = (status: string, owner: string | null = "t1", id = "sub_2") => ({
  id,
  status,
  metadata: owner ? { lumio_tenant_id: owner } : {},
  items: { data: [{ price: { lookup_key: null } }] },
});

beforeEach(() => {
  vi.clearAllMocks();
  m.sub = stored("canceled");
  m.inStripe = [];
  m.configurations = [];
  m.update.mockResolvedValue({});
  m.checkout.mockResolvedValue({ id: "cs_1", url: "https://stripe.test/cs_1" });
  m.portal.mockResolvedValue({ url: "https://stripe.test/portal" });
  m.configCreate.mockResolvedValue({ id: "bpc_new" });
  m.configUpdate.mockImplementation(async (id: string) => ({ id }));
});

describe("POST /billing/subscription", () => {
  it("does not change a running subscription of a suspended studio", async () => {
    m.sub = stored("active");
    const res = await choosePlan(true);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("open_invoice");
    expect(m.update).not.toHaveBeenCalled();
    // A second subscription would be charged next to the first.
    expect(m.checkout).not.toHaveBeenCalled();
  });

  it.each([["canceled"], ["unpaid"], ["paused"]])(
    "a suspended studio whose subscription is %s pays in a new checkout", async (status) => {
      m.sub = stored(status);
      m.inStripe = [inStripe(status, "t1", "sub_1")];
      expect((await choosePlan(true)).json().checkoutUrl).toBe("https://stripe.test/cs_1");
      expect(m.checkout.mock.calls[0][0]).toMatchObject({ payment_method_collection: "always" });
      expect(m.checkout.mock.calls[0][0].subscription_data).not.toHaveProperty("trial_end");
      expect(m.checkout.mock.calls[0][0].subscription_data).not.toHaveProperty("trial_period_days");
    });

  // Our database learns about the purchase from the webhook only.
  it.each([
    ["active", "payment_processing"],
    ["trialing", "payment_processing"],
    ["incomplete", "payment_processing"],
    ["past_due", "open_invoice"],
  ])("no second plan while Stripe has a new one that is %s", async (status, error) => {
    m.inStripe = [inStripe("canceled", "t1", "sub_1"), inStripe(status)];
    const res = await choosePlan(true);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe(error);
    expect(m.checkout).not.toHaveBeenCalled();
  });

  it("subscriptions that are not Lumio's do not matter", async () => {
    m.inStripe = [inStripe("active", null), inStripe("active", "t2", "sub_3")];
    expect((await choosePlan(true)).statusCode).toBe(200);
  });

  it("still changes the plan of a studio that is not suspended in place", async () => {
    m.sub = stored("active");
    m.inStripe = [inStripe("active", "t1", "sub_1")];
    expect((await choosePlan(false)).json().upgraded).toBe(true);
    expect(m.update).toHaveBeenCalledTimes(1);
  });
});

describe("POST /billing/portal", () => {
  const OURS = { id: "bpc_1", metadata: { lumio_portal: "suspended" } };
  const FEATURES = {
    subscription_update: { enabled: false },
    // Allowed, but without a credit that could settle the open invoice.
    subscription_cancel: { enabled: true, mode: "at_period_end", proration_behavior: "none" },
    invoice_history: { enabled: true },
    payment_method_update: { enabled: true },
    customer_update: expect.objectContaining({ enabled: true }),
  };

  it("offers a suspended studio no plan change, whatever the Dashboard says", async () => {
    expect((await openPortal(true)).json().portalUrl).toBe("https://stripe.test/portal");
    const [params, options] = m.configCreate.mock.calls[0];
    expect(params).toMatchObject({ features: FEATURES, metadata: OURS.metadata });
    // Two API instances at the same time get the same configuration.
    expect(options.idempotencyKey).toBeTruthy();
    expect(m.portal.mock.calls[0][0]).toMatchObject({ customer: "cus_1", configuration: "bpc_new" });
  });

  it("uses its configuration again and undoes changes made to it", async () => {
    m.configurations = [{ id: "bpc_x", metadata: {} }, OURS];
    await openPortal(true);
    expect(m.configCreate).not.toHaveBeenCalled();
    expect(m.configUpdate).toHaveBeenCalledWith(
      "bpc_1",
      expect.objectContaining({ active: true, features: expect.objectContaining(FEATURES) })
    );
    expect(m.portal.mock.calls[0][0].configuration).toBe("bpc_1");
  });

  it.each([
    ["created", () => m.configCreate.mockRejectedValue(new Error("no permission"))],
    ["updated", () => {
      m.configurations = [OURS];
      m.configUpdate.mockRejectedValue(new Error("no permission"));
    }],
  ])("opens no portal if the configuration cannot be %s", async (_name, fail) => {
    fail();
    const res = await openPortal(true);
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe("portal_unavailable");
    expect(m.portal).not.toHaveBeenCalled();
  });

  it("leaves the portal of other studios to the Dashboard", async () => {
    await openPortal(false);
    expect(m.portal.mock.calls[0][0]).not.toHaveProperty("configuration");
    expect(m.configCreate).not.toHaveBeenCalled();
  });

  // The portal covers all subscriptions of the customer, not only the stored one.
  it.each([
    ["past_due", "t1", true],
    ["unpaid", "t1", true],
    ["canceled", "t1", false],
    ["unpaid", null, false],
  ])("another subscription that is %s (owner %s) restricts it: %s", async (status, owner, restricted) => {
    m.sub = stored("active");
    m.inStripe = [inStripe("active", "t1", "sub_1"), inStripe(status, owner)];
    expect((await openPortal(false)).statusCode).toBe(200);
    expect("configuration" in m.portal.mock.calls[0][0]).toBe(restricted);
  });
});
