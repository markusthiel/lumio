import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  addOrder,
  eventsOf,
  resetPaymentFakes,
  settings,
  store,
  stripe,
  stripeErrors,
} from "../../../test/print-payment-fakes.js";

vi.mock("../../db.js", async () => ({
  prisma: (await import("../../../test/print-payment-fakes.js")).fakePrisma,
}));
vi.mock("stripe", async () => {
  const fakes = await import("../../../test/print-payment-fakes.js");
  return {
    default: class {
      paymentIntents = fakes.stripe.paymentIntents;
      refunds = fakes.stripe.refunds;
    },
  };
});
vi.mock("../../config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../config.js")>();
  const { settings } = await import("../../../test/print-payment-fakes.js");
  return { config: Object.assign(settings, { ...real.config, ...settings }) };
});
const sendOrderMails = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const enqueuePrintRenders = vi.hoisted(() => vi.fn());
vi.mock("./orders.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendOrderMails,
  enqueuePrintRenders,
}));

import { reconcileOrderPayment, sweepOpenPrintPayments } from "./payment-reconcile.js";

const NOW = new Date("2026-12-22T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

function paidIntent(chargedAt: Date, overrides: object = {}) {
  stripe.paymentIntents.retrieve.mockResolvedValue({
    id: "pi_1",
    status: "succeeded",
    amount_received: 2500,
    currency: "eur",
    latest_charge: { id: "ch_1", created: chargedAt.getTime() / 1000, refunded: false },
    ...overrides,
  });
}

beforeEach(() => {
  resetPaymentFakes();
  sendOrderMails.mockClear();
  enqueuePrintRenders.mockClear();
});

describe("reconcileOrderPayment", () => {
  it("records a payment whose event never arrived, at the time it was made", async () => {
    addOrder({ createdAt: hoursAgo(3) });
    paidIntent(hoursAgo(2));
    expect(await reconcileOrderPayment("o1", NOW)).toBe("paid");
    expect(store.orders[0]).toMatchObject({
      status: "paid",
      stripeChargeId: "ch_1",
      paidAt: hoursAgo(2),
    });
    expect(eventsOf("mark_paid")).toHaveLength(1);
    expect(enqueuePrintRenders).toHaveBeenCalledWith("o1");
    // Recent enough for the mail sweeper, which sends both mails.
    expect(sendOrderMails).not.toHaveBeenCalled();
  });

  it("tells only the studio about a payment found much later", async () => {
    addOrder();
    paidIntent(hoursAgo(400));
    await reconcileOrderPayment("o1", NOW);
    expect(sendOrderMails).toHaveBeenCalledWith("o1", "paid_studio");
    // Keeps the mail sweeper from writing to the customer as well.
    expect(eventsOf("mails_sent_paid")).toHaveLength(1);
  });

  it.each(["cancelled", "refunded", "paid"])(
    "stores a payment for an order that is already %s and flags it",
    async (status) => {
      addOrder({ status });
      paidIntent(hoursAgo(1));
      expect(await reconcileOrderPayment("o1", NOW)).toBe("late_payment");
      expect(store.orders[0]).toMatchObject({ status, stripeChargeId: "ch_1", refundMethod: null });
      expect(eventsOf("late_payment")[0].data).toMatchObject({ orderStatus: status });
    }
  );

  it("does not flag a payment that was already given back at Stripe", async () => {
    addOrder({ status: "cancelled" });
    paidIntent(hoursAgo(1), {
      latest_charge: { id: "ch_1", created: 1, refunded: true },
    });
    expect(await reconcileOrderPayment("o1", NOW)).toBe("already_refunded");
    expect(store.orders[0]).toMatchObject({ status: "cancelled", refundMethod: "external" });
    expect(eventsOf("late_payment")).toHaveLength(0);
  });

  it("closes a waiting order whose payment was already given back", async () => {
    addOrder();
    paidIntent(hoursAgo(1), {
      latest_charge: { id: "ch_1", created: 1, refunded: true },
    });
    expect(await reconcileOrderPayment("o1", NOW)).toBe("already_refunded");
    expect(store.orders[0]).toMatchObject({ status: "refunded", refundMethod: "external" });
  });

  it("refuses a payment over another amount", async () => {
    addOrder();
    paidIntent(hoursAgo(1), { amount_received: 100 });
    await expect(reconcileOrderPayment("o1", NOW)).rejects.toThrow(/amount/);
    expect(store.orders[0].status).toBe("pending_payment");
  });

  it("leaves an open payment alone until it expires", async () => {
    addOrder({ createdAt: hoursAgo(6 * 24) });
    expect(await reconcileOrderPayment("o1", NOW)).toBe("open");
    expect(stripe.paymentIntents.cancel).not.toHaveBeenCalled();
  });

  it("expires an abandoned order, cancelling the PaymentIntent first", async () => {
    addOrder({ createdAt: hoursAgo(8 * 24) });
    expect(await reconcileOrderPayment("o1", NOW)).toBe("expired");
    expect(stripe.paymentIntents.cancel).toHaveBeenCalled();
    expect(store.orders[0].status).toBe("cancelled");
    expect(eventsOf("cancel")[0]).toMatchObject({
      actor: "system",
      data: { reason: "payment_timeout" },
    });
  });

  it("never expires a payment that is being processed", async () => {
    addOrder({ createdAt: hoursAgo(30 * 24) });
    stripe.paymentIntents.retrieve.mockResolvedValue({ id: "pi_1", status: "processing" });
    expect(await reconcileOrderPayment("o1", NOW)).toBe("open");
    expect(store.orders[0].status).toBe("pending_payment");
  });

  it("expires an order whose checkout never got a PaymentIntent", async () => {
    addOrder({ createdAt: hoursAgo(8 * 24), stripePaymentIntentId: null });
    expect(await reconcileOrderPayment("o1", NOW)).toBe("expired");
  });

  it.each([
    ["resource_missing", stripeErrors.intentMissing],
    ["account_invalid", stripeErrors.accountInvalid],
  ])("expires an order whose payment is out of reach (%s)", async (reason, error) => {
    addOrder({ createdAt: hoursAgo(8 * 24) });
    stripe.paymentIntents.retrieve.mockRejectedValue(error());
    expect(await reconcileOrderPayment("o1", NOW)).toBe("expired");
    expect(eventsOf("cancel")[0].data).toMatchObject({
      reason: "payment_timeout",
      stripeUnreachable: reason,
    });
  });

  it("does not hurry when a payment is out of reach", async () => {
    addOrder({ createdAt: hoursAgo(24) });
    stripe.paymentIntents.retrieve.mockRejectedValue(stripeErrors.accountInvalid());
    expect(await reconcileOrderPayment("o1", NOW)).toBe("open");
    expect(store.orders[0].status).toBe("pending_payment");
  });

  it("reports a closed order whose payment is out of reach", async () => {
    addOrder({ status: "cancelled" });
    stripe.paymentIntents.retrieve.mockRejectedValue(stripeErrors.intentMissing());
    expect(await reconcileOrderPayment("o1", NOW)).toBe("unreachable");
    expect(store.events).toHaveLength(0);
  });

  it("expires nothing on a temporary error", async () => {
    addOrder({ createdAt: hoursAgo(8 * 24) });
    stripe.paymentIntents.retrieve.mockRejectedValue(
      stripeErrors.other("StripeAPIError", 500)
    );
    await expect(reconcileOrderPayment("o1", NOW)).rejects.toThrow();
    expect(store.orders[0].status).toBe("pending_payment");
  });

  it("cancels a PaymentIntent left open on a closed order", async () => {
    addOrder({ status: "cancelled" });
    expect(await reconcileOrderPayment("o1", NOW)).toBe("intent_cancelled");
    expect(stripe.paymentIntents.cancel).toHaveBeenCalled();
    expect(store.orders[0].status).toBe("cancelled");
  });
});

describe("sweepOpenPrintPayments", () => {
  it("still expires orders after the Stripe key was removed", async () => {
    addOrder({ createdAt: hoursAgo(8 * 24) });
    settings.STRIPE_SECRET_KEY = undefined;
    await sweepOpenPrintPayments(NOW);
    expect(store.orders[0].status).toBe("cancelled");
    expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
  });

  it("checks waiting online orders only, and goes on after an error", async () => {
    addOrder({ id: "a", createdAt: hoursAgo(200), stripePaymentIntentId: "pi_bad" });
    addOrder({ id: "b", createdAt: hoursAgo(200) });
    addOrder({ id: "c", createdAt: hoursAgo(0.5) }); // checkout still running
    addOrder({ id: "d", createdAt: hoursAgo(200), paymentMode: "offline_invoice" });
    stripe.paymentIntents.retrieve.mockImplementation(async (id: string) => {
      if (id === "pi_bad") throw new Error("boom");
      return { id, status: "requires_payment_method" };
    });
    await sweepOpenPrintPayments(NOW);
    expect(store.orders.map((o) => o.status)).toEqual([
      "pending_payment",
      "cancelled",
      "pending_payment",
      "pending_payment",
    ]);
  });
});
