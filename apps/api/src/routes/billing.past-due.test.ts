import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Choosing a plan while the subscription is past due. A studio that is
 * locked for it needs its open invoice paid: changing the plan in place pays
 * nothing, and a second subscription would be charged beside the first.
 */
const m = vi.hoisted(() => ({
  sub: {} as Record<string, unknown>,
  invoice: null as unknown,
  update: vi.fn(),
  checkout: vi.fn(),
  portal: vi.fn(),
  configuration: vi.fn(),
  running: vi.fn(),
  billingOnly: false,
}));

vi.mock("../db.js", () => ({
  prisma: {
    billingPlan: { findUnique: async () => ({ stripePriceIdMonthly: "price_1" }) },
    tenant: { findUnique: async () => ({ stripeCustomerId: "cus_1", customDomain: null }) },
    billingSubscription: { findUnique: async () => m.sub },
  },
}));
vi.mock("../services/stripe-service.js", () => ({
  ensureStripeCustomer: async () => "cus_1",
  endTrialNow: vi.fn(),
  suspendedPortalConfiguration: m.configuration,
  findRunningSubscription: m.running,
}));
vi.mock("../services/stripe-client.js", () => ({
  isStripeEnabled: () => true,
  getStripe: () => ({
    subscriptions: { update: m.update, retrieve: async () => ({ latest_invoice: m.invoice }) },
    checkout: { sessions: { create: m.checkout } },
    billingPortal: { sessions: { create: m.portal } },
  }),
}));

import { registerBillingRoutes } from "./billing.js";

const app = Fastify();
app.decorateRequest("requireOwner", function () {
  return { user: { id: "u1" }, billingOnly: m.billingOnly };
} as never);
app.decorateRequest("tenantId", "t1");
await registerBillingRoutes(app);

const post = (url: string, payload: object = {}) => app.inject({ method: "POST", url, payload });

async function choosePlan() {
  const res = await post("/billing/subscription", { plan: "solo", interval: "monthly" });
  expect(res.statusCode).toBe(200);
  return res.json();
}

beforeEach(() => {
  m.billingOnly = false;
  m.configuration.mockReset().mockResolvedValue("bpc_1");
  m.running.mockReset().mockResolvedValue("open_invoice");
  m.sub = {
    stripeSubscriptionId: "sub_1",
    stripePlanItemId: "si_1",
    status: "past_due",
    readOnlySince: new Date(),
  };
  m.invoice = { status: "open", hosted_invoice_url: "https://invoice.stripe.test/1" };
  m.update.mockReset().mockResolvedValue({});
  m.checkout.mockReset().mockResolvedValue({ id: "cs_1", url: "https://checkout.stripe.test/1" });
  m.portal.mockReset().mockResolvedValue({ url: "https://portal.stripe.test/1" });
});

describe("choosing a plan while past due", () => {
  it("sends a locked studio to its open invoice", async () => {
    expect(await choosePlan()).toEqual({ checkoutUrl: "https://invoice.stripe.test/1" });
    expect(m.update).not.toHaveBeenCalled();
    expect(m.checkout).not.toHaveBeenCalled();
  });

  it("does the same for the owner of a suspended studio", async () => {
    m.billingOnly = true;
    expect(await choosePlan()).toEqual({ checkoutUrl: "https://invoice.stripe.test/1" });
  });

  it("does not, while another purchase is still being processed", async () => {
    m.billingOnly = true;
    m.running.mockResolvedValue("payment_processing");
    const res = await post("/billing/subscription", { plan: "solo" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("payment_processing");
  });

  it.each([[null], [{ status: "draft", hosted_invoice_url: null }]])(
    "sends it to the portal without an open invoice (%j)",
    async (invoice) => {
      m.invoice = invoice;
      expect(await choosePlan()).toEqual({ checkoutUrl: "https://portal.stripe.test/1" });
      // Not the default portal, it may offer the plan change refused here.
      expect(m.portal.mock.calls[0][0].configuration).toBe("bpc_1");
      expect(m.update).not.toHaveBeenCalled();
    }
  );

  it("changes the plan in place while the studio is not locked, as before", async () => {
    m.sub.readOnlySince = null;
    expect((await choosePlan()).upgraded).toBe(true);
    expect(m.update).toHaveBeenCalledTimes(1);
  });

  it("opens a checkout for a subscription that is over, as before", async () => {
    m.sub.status = "canceled";
    expect((await choosePlan()).checkoutUrl).toBe("https://checkout.stripe.test/1");
  });
});

describe("the portal of a studio that is read-only for a missing payment", () => {
  it("offers no plan change", async () => {
    expect((await post("/billing/portal")).statusCode).toBe(200);
    expect(m.portal.mock.calls[0][0].configuration).toBe("bpc_1");
  });

  it("stays closed if that cannot be ensured", async () => {
    m.configuration.mockRejectedValue(new Error("no permission"));
    for (const res of [
      await post("/billing/portal"),
      ((m.invoice = null), await post("/billing/subscription", { plan: "solo" })),
    ]) {
      expect(res.statusCode).toBe(502);
      expect(res.json().error).toBe("portal_unavailable");
    }
    expect(m.portal).not.toHaveBeenCalled();
  });

  it("is the default one while the studio is not locked", async () => {
    m.sub.readOnlySince = null;
    await post("/billing/portal");
    expect(m.portal.mock.calls[0][0]).not.toHaveProperty("configuration");
  });
});
