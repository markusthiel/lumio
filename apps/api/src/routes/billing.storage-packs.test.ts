import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const GIB = 1024n ** 3n;
const m = vi.hoisted(() => ({
  stored: {} as Record<string, unknown> | null,
  sub: {} as Record<string, any>,
  used: 0n,
  addonGib: 0,
  prices: [] as { id: string }[],
  update: vi.fn(),
  save: vi.fn(),
  log: vi.fn(),
}));

vi.mock("../db.js", () => ({
  prisma: {
    billingPlan: {
      findUnique: async () => ({ stripePriceIdMonthly: "plan_m", stripePriceIdYearly: "plan_y" }),
    },
    tenant: { findUnique: async () => ({ customDomain: null }) },
    billingSubscription: { findUnique: async () => m.stored, updateMany: m.save },
  },
}));
vi.mock("../services/audit.js", () => ({ logEvent: m.log }));
vi.mock("../services/usage.js", async () => {
  const { PLANS } = await import("../services/plans.js");
  return {
    getTenantUsage: async () => ({
      plan: PLANS.solo,
      storageAddonGib: m.addonGib,
      storageBytesUsed: m.used,
    }),
  };
});
vi.mock("../services/stripe-service.js", () => ({
  ensureStripeCustomer: async () => "cus_1",
  isPaymentMissing: (s: string) => s === "past_due" || s === "unpaid",
}));
vi.mock("../services/stripe-client.js", () => ({
  isStripeEnabled: () => true,
  getStripe: () => ({
    subscriptions: { update: m.update, retrieve: async () => m.sub },
    prices: {
      list: async ({ lookup_keys }: { lookup_keys: string[] }) => ({
        data: m.prices.length ? m.prices : [{ id: `price:${lookup_keys[0]}` }],
      }),
    },
  }),
}));

import { registerBillingRoutes } from "./billing.js";

const app = Fastify();
app.decorateRequest("requireOwner", function () {
  return { user: { id: "u1" }, billingOnly: false };
} as never);
app.decorateRequest("tenantId", "t1");
await registerBillingRoutes(app);

const book = (packs: unknown) =>
  app.inject({ method: "PUT", url: "/billing/storage-packs", payload: { packs } as object });

const planItem = (interval: "month" | "year") => ({
  id: "si_plan",
  quantity: 1,
  price: {
    lookup_key: interval === "year" ? "plan_solo_yearly" : "plan_solo_monthly",
    recurring: { interval },
  },
});
const packItem = (quantity: number, interval = "monthly") => ({
  id: "si_pack",
  quantity,
  price: { lookup_key: `storage_pack_${interval}` },
});
const withItems = (...data: object[]) => ({ id: "sub_1", status: "active", items: { data } });

beforeEach(() => {
  m.stored = {
    stripeSubscriptionId: "sub_1",
    stripePlanItemId: "si_plan",
    status: "active",
    billingInterval: "monthly",
    plan: { slug: "solo" },
  };
  m.sub = withItems(planItem("month"));
  m.used = 0n;
  m.addonGib = 0;
  m.prices = [];
  m.update.mockReset().mockResolvedValue(withItems(planItem("month"), packItem(2)));
  m.save.mockReset().mockResolvedValue({ count: 1 });
  m.log.mockReset().mockResolvedValue(undefined);
});

describe("booking storage packs", () => {
  it("adds the packs to the subscription and charges them at once", async () => {
    const res = await book(2);
    expect(res.json()).toEqual({ packs: 2, storageAddonGib: 400 });
    expect(m.update).toHaveBeenCalledWith("sub_1", {
      items: [{ price: "price:storage_pack_monthly", quantity: 2 }],
      proration_behavior: "always_invoice",
      payment_behavior: "error_if_incomplete",
    });
    expect(m.save.mock.calls[0][0].data).toEqual({
      storageAddonGib: 400,
      stripeStorageAddonItemId: "si_pack",
    });
    expect(m.log.mock.calls[0][0].payload).toMatchObject({ packs: 2, previousPacks: 0 });
  });

  it("uses the yearly price for a yearly plan", async () => {
    m.sub = withItems(planItem("year"));
    await book(1);
    expect(m.update.mock.calls[0][1].items[0].price).toBe("price:storage_pack_yearly");
  });

  it("changes the quantity of booked packs, without an invoice for fewer", async () => {
    m.sub = withItems(planItem("month"), packItem(3));
    m.addonGib = 600;
    await book(1);
    expect(m.update).toHaveBeenCalledWith("sub_1", {
      items: [{ id: "si_pack", quantity: 1 }],
      proration_behavior: "create_prorations",
    });
  });

  it("removes the item for no packs", async () => {
    m.sub = withItems(planItem("month"), packItem(1));
    m.addonGib = 200;
    m.update.mockResolvedValue(withItems(planItem("month")));
    await book(0);
    expect(m.update.mock.calls[0][1].items).toEqual([{ id: "si_pack", deleted: true }]);
    expect(m.save.mock.calls[0][0].data.stripeStorageAddonItemId).toBeNull();
  });

  it("does not charge the same number twice", async () => {
    m.sub = withItems(planItem("month"), packItem(2));
    expect((await book(2)).statusCode).toBe(200);
    expect(m.update).not.toHaveBeenCalled();
    expect(m.log).not.toHaveBeenCalled();
  });

  it("keeps storage that is in use", async () => {
    m.sub = withItems(planItem("month"), packItem(1));
    m.addonGib = 200;
    m.used = 600n * GIB;
    const res = await book(0);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("storage_in_use");
    expect(m.update).not.toHaveBeenCalled();
  });

  it("books nothing if the payment is declined", async () => {
    m.update.mockRejectedValue(Object.assign(new Error("declined"), { statusCode: 402 }));
    const res = await book(1);
    expect(res.statusCode).toBe(402);
    expect(res.json().error).toBe("payment_declined");
    expect(m.save).not.toHaveBeenCalled();
    expect(m.log).not.toHaveBeenCalled();
  });

  it.each([
    ["trialing", "no_paid_plan"],
    ["canceled", "no_paid_plan"],
    ["past_due", "open_invoice"],
    ["unpaid", "open_invoice"],
  ])("refuses a subscription that is %s", async (status, error) => {
    m.sub.status = status;
    const res = await book(1);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe(error);
    expect(m.update).not.toHaveBeenCalled();
  });

  it("refuses a free plan", async () => {
    m.stored = { stripeSubscriptionId: null };
    expect((await book(1)).json().error).toBe("no_paid_plan");
  });

  it.each([[-1], [1.5], [51], ["2"]])("refuses %j packs", async (packs) => {
    expect((await book(packs)).statusCode).toBe(400);
  });
});

describe("changing the plan with booked packs", () => {
  const change = (interval: string) =>
    app.inject({
      method: "POST",
      url: "/billing/subscription",
      payload: { plan: "studio", interval },
    });

  it("moves the packs to the new interval, Stripe allows only one", async () => {
    m.sub = withItems(planItem("month"), packItem(2));
    expect((await change("yearly")).statusCode).toBe(200);
    expect(m.update.mock.calls[0][1].items).toEqual([
      { id: "si_plan", price: "plan_y" },
      { id: "si_pack", price: "price:storage_pack_yearly" },
    ]);
  });

  it("leaves them alone within the same interval", async () => {
    m.sub = withItems(planItem("month"), packItem(2));
    await change("monthly");
    expect(m.update.mock.calls[0][1].items).toEqual([{ id: "si_plan", price: "plan_m" }]);
  });
});
