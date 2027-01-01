import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ensurePrice, moveSubscriptions, type CurrentPrice } from "./stripe-prices.js";

const prices = { list: vi.fn(), create: vi.fn(), update: vi.fn() };
const subscriptions = { list: vi.fn(), update: vi.fn() };
const stripe = { prices, subscriptions } as unknown as Stripe;
const quiet = { log: () => {} };

const spec = {
  productId: "prod_1", lookupKey: "plan_start_monthly", unitAmount: 900,
  interval: "month" as const, taxBehavior: "inclusive" as const,
};
const current: CurrentPrice[] = [
  { id: "price_m", productId: "prod_1", interval: "month", unitAmount: 900 },
  { id: "price_y", productId: "prod_1", interval: "year", unitAmount: 9000 },
];
const item = (price: object) => ({
  id: "si_1",
  price: {
    id: "price_old", product: "prod_1", unit_amount: 900,
    recurring: { interval: "month", interval_count: 1 }, ...price,
  },
});
const subs = (...list: object[]) =>
  subscriptions.list.mockReturnValue((async function* () { yield* list; })());

beforeEach(() => {
  vi.resetAllMocks();
  prices.create.mockResolvedValue({ id: "price_new" });
});

describe("ensurePrice", () => {
  it("replaces a price with another tax behaviour and keeps the lookup key", async () => {
    prices.list.mockResolvedValue({
      data: [{ id: "price_old", unit_amount: 900, tax_behavior: "exclusive" }],
    });
    expect((await ensurePrice(stripe, spec, quiet)).id).toBe("price_new");
    expect(prices.create.mock.calls[0]![0]).toMatchObject({
      unit_amount: 900, tax_behavior: "inclusive", transfer_lookup_key: true,
    });
    expect(prices.update).toHaveBeenCalledWith("price_old", { active: false });
  });

  it("keeps a price that fits, also an old one without a tax behaviour", async () => {
    prices.list.mockResolvedValue({
      data: [{ id: "price_old", unit_amount: 900, tax_behavior: "unspecified" }],
    });
    const kept = await ensurePrice(stripe, { ...spec, taxBehavior: "exclusive" }, quiet);
    expect(kept.id).toBe("price_old");
    expect(prices.create).not.toHaveBeenCalled();
  });

  it("changes nothing in a dry run", async () => {
    prices.list.mockResolvedValue({ data: [] });
    await ensurePrice(stripe, spec, { ...quiet, dryRun: true });
    expect(prices.create).not.toHaveBeenCalled();
  });
});

describe("moveSubscriptions", () => {
  it("moves running subscriptions without charging anything", async () => {
    subs({ id: "sub_1", status: "trialing", items: { data: [item({})] } });
    expect(await moveSubscriptions(stripe, current, quiet)).toEqual({ moved: 1, skipped: 0, failed: 0 });
    expect(subscriptions.update).toHaveBeenCalledWith("sub_1", {
      items: [{ id: "si_1", price: "price_m" }], proration_behavior: "none",
    });
  });

  it("keeps the interval", async () => {
    const yearly = { unit_amount: 9000, recurring: { interval: "year", interval_count: 1 } };
    subs({ id: "sub_1", status: "active", items: { data: [item(yearly)] } });
    await moveSubscriptions(stripe, current, quiet);
    expect(subscriptions.update.mock.calls[0]![1].items[0].price).toBe("price_y");
  });

  it("leaves alone what is over, moved, of another product or has another amount", async () => {
    subs(
      { id: "sub_1", status: "canceled", items: { data: [item({})] } },
      { id: "sub_2", status: "active", items: { data: [item({ id: "price_m" })] } },
      { id: "sub_3", status: "active", items: { data: [item({ product: "prod_x" })] } },
      { id: "sub_4", status: "active", items: { data: [item({ unit_amount: 700 })] } }
    );
    expect(await moveSubscriptions(stripe, current, quiet)).toEqual({ moved: 0, skipped: 1, failed: 0 });
    expect(subscriptions.update).not.toHaveBeenCalled();
  });

  it("goes on after an error and reports it", async () => {
    subs(
      { id: "sub_1", status: "active", items: { data: [item({})] } },
      { id: "sub_2", status: "active", items: { data: [item({})] } }
    );
    subscriptions.update.mockRejectedValueOnce(new Error("no"));
    expect(await moveSubscriptions(stripe, current, quiet)).toEqual({ moved: 1, skipped: 0, failed: 1 });
  });

  it("changes nothing in a dry run", async () => {
    subs({ id: "sub_1", status: "active", items: { data: [item({})] } });
    expect((await moveSubscriptions(stripe, current, { ...quiet, dryRun: true })).moved).toBe(1);
    expect(subscriptions.update).not.toHaveBeenCalled();
  });
});
