import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Choosing a plan while the subscription is past due, from the first day on.
 * The open invoice has to be paid first: changing the plan in place pays
 * nothing, its credit could even settle the invoice, and a second
 * subscription would be charged beside the first.
 */
const m = vi.hoisted(() => ({
  sub: {} as Record<string, unknown>,
  invoice: null as unknown,
  update: vi.fn(),
  checkout: vi.fn(),
  portal: vi.fn(),
  configuration: vi.fn(),
  running: vi.fn(),
  missing: vi.fn(),
  liveStatus: "active",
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
  hasMissingPayment: m.missing,
  isPaymentMissing: (s: string) => s === "past_due" || s === "unpaid",
}));
vi.mock("../services/stripe-client.js", () => ({
  isStripeEnabled: () => true,
  getStripe: () => ({
    subscriptions: { update: m.update, retrieve: async () => ({ status: m.liveStatus, latest_invoice: m.invoice }) },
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
  m.liveStatus = "active";
  m.missing.mockReset().mockResolvedValue(false);
  m.configuration.mockReset().mockResolvedValue("bpc_1");
  m.running.mockReset().mockResolvedValue("open_invoice");
  m.sub = {
    stripeSubscriptionId: "sub_1",
    stripePlanItemId: "si_1",
    billingInterval: "monthly",
    plan: { slug: "start" },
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

  it("sends a studio that is not locked yet to its open invoice, too", async () => {
    m.sub.readOnlySince = null;
    expect(await choosePlan()).toEqual({ checkoutUrl: "https://invoice.stripe.test/1" });
    m.invoice = null;
    expect(await choosePlan()).toEqual({ checkoutUrl: "https://portal.stripe.test/1" });
    expect(m.portal.mock.calls[0][0].configuration).toBe("bpc_1");
    expect(m.update).not.toHaveBeenCalled();
    expect(m.checkout).not.toHaveBeenCalled();
  });

  // The webhook can be late, so the stored status is not enough.
  it.each([["past_due"], ["unpaid"]])("believes Stripe if it says %s already", async (status) => {
    Object.assign(m.sub, { status: "active", readOnlySince: null });
    m.liveStatus = status;
    expect(await choosePlan()).toEqual({ checkoutUrl: "https://invoice.stripe.test/1" });
    expect(m.update).not.toHaveBeenCalled();
  });

  it.each([["active"], ["trialing"]])("changes the plan in place while %s", async (status) => {
    Object.assign(m.sub, { status, readOnlySince: null });
    expect((await choosePlan()).upgraded).toBe(true);
    expect(m.update).toHaveBeenCalledTimes(1);
  });

  it("opens a checkout for a subscription that is over, as before", async () => {
    m.sub.status = "canceled";
    expect((await choosePlan()).checkoutUrl).toBe("https://checkout.stripe.test/1");
  });
});

describe("the portal of a studio with a missing payment", () => {
  it.each([
    ["past_due", null],
    ["unpaid", null],
    ["past_due", new Date()],
    ["canceled", new Date()],
  ])("offers no plan change (%s, read-only since %s)", async (status, readOnlySince) => {
    Object.assign(m.sub, { status, readOnlySince });
    expect((await post("/billing/portal")).statusCode).toBe(200);
    expect(m.portal.mock.calls[0][0].configuration).toBe("bpc_1");
  });

  it("offers none either if only Stripe knows about it", async () => {
    Object.assign(m.sub, { status: "active", readOnlySince: null });
    m.missing.mockResolvedValue(true);
    await post("/billing/portal");
    expect(m.missing).toHaveBeenCalledWith("t1", "cus_1", "sub_1");
    expect(m.portal.mock.calls[0][0].configuration).toBe("bpc_1");
  });

  it("stays closed if Stripe cannot be asked", async () => {
    Object.assign(m.sub, { status: "active", readOnlySince: null });
    m.missing.mockRejectedValue(new Error("down"));
    expect((await post("/billing/portal")).statusCode).toBe(500);
    expect(m.portal).not.toHaveBeenCalled();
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

  it.each([["active"], ["trialing"]])("is the default one while %s", async (status) => {
    Object.assign(m.sub, { status, readOnlySince: null });
    await post("/billing/portal");
    expect(m.portal.mock.calls[0][0]).not.toHaveProperty("configuration");
  });
});
