import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  addOrder,
  eventsOf,
  hooks,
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
  const helper = await import("../../../test/print-payment-fakes.js");
  return {
    default: class {
      paymentIntents = helper.stripe.paymentIntents;
      refunds = helper.stripe.refunds;
      accounts = helper.stripe.accounts;
    },
  };
});
vi.mock("../../config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../config.js")>();
  const { settings } = await import("../../../test/print-payment-fakes.js");
  return { config: Object.assign(settings, { ...real.config, ...settings }) };
});
const enqueue = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../queue.js", () => ({ enqueue, Queues: { FILE_PROCESSING: "file" } }));

import { allowedTransitionsFor, transitionOrder } from "./orders.js";
import { createPaymentIntentForOrder } from "./payment.js";
import { disconnectAccount } from "./stripe-connect.js";

const onAccount = { stripeAccount: "acct_1" };
const code = (c: string) => expect.objectContaining({ code: c });

beforeEach(resetPaymentFakes);

describe("cancel and manual mark_paid while an online payment is open", () => {
  it.each([
    { type: "cancel", status: "cancelled" },
    { type: "mark_paid", status: "paid" },
    { type: "approve_cod", status: "confirmed" },
  ] as const)("$type cancels the PaymentIntent first", async ({ type, status }) => {
    addOrder();
    await transitionOrder("o1", { type, actor: "studio" });
    expect(stripe.paymentIntents.cancel).toHaveBeenCalledWith("pi_1", undefined, onAccount);
    expect(store.orders[0].status).toBe(status);
  });

  it.each([
    ["succeeded", "online_payment_received"],
    ["processing", "online_payment_processing"],
  ])("both refuse when the payment is %s", async (intentStatus, errorCode) => {
    addOrder();
    stripe.paymentIntents.retrieve.mockResolvedValue({ id: "pi_1", status: intentStatus });
    for (const type of ["cancel", "mark_paid"] as const) {
      await expect(transitionOrder("o1", { type, actor: "studio" })).rejects.toEqual(
        code(errorCode)
      );
    }
    expect(store.orders[0].status).toBe("pending_payment");
    expect(store.events).toHaveLength(0);
  });

  it("keeps the order as it is when Stripe cannot be reached", async () => {
    addOrder();
    stripe.paymentIntents.cancel.mockRejectedValue(new Error("network"));
    await expect(
      transitionOrder("o1", { type: "cancel", actor: "studio" })
    ).rejects.toEqual(code("payment_cancel_failed"));
    expect(store.orders[0].status).toBe("pending_payment");
  });

  // Nobody can pay these through this installation any more, and asking
  // again will not change that. The order must not be stuck because of it.
  it.each([
    ["resource_missing", stripeErrors.intentMissing],
    ["account_invalid", stripeErrors.accountInvalid],
  ])("goes on when Stripe answers %s, and says so in the timeline", async (reason, error) => {
    stripe.paymentIntents.retrieve.mockRejectedValue(error());
    for (const [type, status] of [
      ["cancel", "cancelled"],
      ["mark_paid", "paid"],
      ["approve_cod", "confirmed"],
    ] as const) {
      store.orders.length = 0;
      store.events.length = 0;
      addOrder();
      await transitionOrder("o1", { type, actor: "studio" });
      expect(store.orders[0].status).toBe(status);
      expect(eventsOf(type)[0].data).toMatchObject({ stripeUnreachable: reason });
    }
  });

  it("goes on without a Stripe key", async () => {
    addOrder();
    settings.STRIPE_SECRET_KEY = undefined;
    await transitionOrder("o1", { type: "cancel", actor: "studio" });
    expect(store.orders[0].status).toBe("cancelled");
    expect(eventsOf("cancel")[0].data).toMatchObject({ stripeUnreachable: "not_configured" });
    expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
  });

  it.each([
    ["StripeConnectionError", undefined, undefined],
    ["StripeRateLimitError", 429, undefined],
    ["StripeAuthenticationError", 401, undefined],
    ["StripeAPIError", 500, undefined],
    ["StripePermissionError", 403, "more_permissions_required"],
  ])("still refuses on %s", async (type, statusCode, errorCode) => {
    addOrder();
    stripe.paymentIntents.retrieve.mockRejectedValue(
      stripeErrors.other(type, statusCode, errorCode)
    );
    await expect(
      transitionOrder("o1", { type: "cancel", actor: "studio" })
    ).rejects.toEqual(code("payment_cancel_failed"));
    expect(store.orders[0].status).toBe("pending_payment");
  });

  it("does not look for the payment on an account connected after the order", async () => {
    addOrder();
    store.connect[0].createdAt = new Date("2026-12-10T00:00:00Z");
    stripe.paymentIntents.retrieve.mockRejectedValue(stripeErrors.intentMissing());
    await expect(
      transitionOrder("o1", { type: "cancel", actor: "studio" })
    ).rejects.toEqual(code("payment_account_missing"));
    expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
    expect(store.orders[0].status).toBe("pending_payment");
  });

  it("cancels an offline order without asking Stripe", async () => {
    addOrder({ paymentMode: "offline_invoice", stripePaymentIntentId: null });
    await transitionOrder("o1", { type: "cancel", actor: "studio" });
    expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
    expect(store.orders[0].status).toBe("cancelled");
  });
});

describe("status changes are conditional on the status that was read", () => {
  it("does not overwrite a payment that arrived in between", async () => {
    addOrder({ stripePaymentIntentId: null });
    hooks.beforeUpdate = () => Object.assign(store.orders[0], { status: "paid" });
    await expect(
      transitionOrder("o1", { type: "cancel", actor: "studio" })
    ).rejects.toEqual(code("order_changed"));
    expect(store.orders[0].status).toBe("paid");
    expect(store.events).toHaveLength(0);
  });

  it("does not close an order that got its PaymentIntent in between", async () => {
    addOrder({ stripePaymentIntentId: null });
    hooks.beforeUpdate = () =>
      Object.assign(store.orders[0], { stripePaymentIntentId: "pi_new" });
    await expect(
      transitionOrder("o1", { type: "cancel", actor: "studio" })
    ).rejects.toEqual(code("order_changed"));
    expect(store.orders[0].status).toBe("pending_payment");
  });

  it("does not record the same collected payment twice", async () => {
    addOrder({ status: "confirmed", paymentMode: "cash_on_delivery" });
    hooks.beforeUpdate = () => Object.assign(store.orders[0], { paidAt: new Date() });
    await expect(
      transitionOrder("o1", {
        type: "collect_payment",
        actor: "studio",
        paymentMethod: "cash",
      })
    ).rejects.toEqual(code("order_changed"));
  });
});

describe("refund", () => {
  const paidOnline = { status: "paid", stripeChargeId: "ch_1", paidAt: new Date() };

  it("is refunded once Stripe confirmed it", async () => {
    addOrder(paidOnline);
    await transitionOrder("o1", { type: "refund", actor: "studio" });
    const [params, options] = stripe.refunds.create.mock.calls[0];
    expect(params.charge).toBe("ch_1");
    expect(params).not.toHaveProperty("reverse_transfer");
    expect(params).not.toHaveProperty("refund_application_fee");
    expect(options).toEqual({ ...onAccount, idempotencyKey: expect.any(String) });
    expect(store.orders[0]).toMatchObject({ status: "refunded", refundMethod: "stripe" });
    expect(eventsOf("refund")[0].data).toMatchObject({ refundId: "re_1", chargeId: "ch_1" });
  });

  it("returns the application fee when one was charged", async () => {
    addOrder({ ...paidOnline, applicationFeeCents: 50 });
    await transitionOrder("o1", { type: "refund", actor: "studio" });
    expect(stripe.refunds.create.mock.calls[0][0].refund_application_fee).toBe(true);
  });

  it("keeps the status and records the attempt when Stripe refuses", async () => {
    addOrder(paidOnline);
    stripe.refunds.create.mockRejectedValue(
      Object.assign(new Error("no funds"), { code: "balance_insufficient" })
    );
    await expect(
      transitionOrder("o1", { type: "refund", actor: "studio" })
    ).rejects.toEqual(code("refund_failed"));
    expect(store.orders[0]).toMatchObject({ status: "paid", refundMethod: null });
    expect(eventsOf("refund_failed")[0].data).toMatchObject({
      stripeCode: "balance_insufficient",
    });
  });

  it("keeps the status while Stripe still processes the refund", async () => {
    addOrder(paidOnline);
    stripe.refunds.create.mockResolvedValue({ id: "re_1", status: "pending" });
    await expect(
      transitionOrder("o1", { type: "refund", actor: "studio" })
    ).rejects.toEqual(code("refund_pending"));
    expect(eventsOf("refund_pending")).toHaveLength(1);
    expect(eventsOf("refund_pending")[0]).toMatchObject({
      actor: "studio",
      data: { refundId: "re_1" },
    });
    // Another click while it is pending adds no second entry.
    stripe.refunds.list.mockResolvedValue({
      data: [{ id: "re_1", status: "pending", amount: 2500 }],
    });
    await expect(
      transitionOrder("o1", { type: "refund", actor: "studio" })
    ).rejects.toEqual(code("refund_pending"));
    expect(eventsOf("refund_pending")).toHaveLength(1);
    // Clicked again later: the same refund is found, no second one is made.
    stripe.refunds.list.mockResolvedValue({
      data: [{ id: "re_1", status: "succeeded", amount: 2500 }],
    });
    await transitionOrder("o1", { type: "refund", actor: "studio" });
    expect(stripe.refunds.create).toHaveBeenCalledTimes(1);
    expect(store.orders[0].status).toBe("refunded");
  });

  it("records a confirmed refund although the order moved on meanwhile", async () => {
    addOrder(paidOnline);
    hooks.beforeUpdate = () => Object.assign(store.orders[0], { status: "in_production" });
    await transitionOrder("o1", { type: "refund", actor: "studio" });
    expect(store.orders[0]).toMatchObject({ status: "refunded", refundMethod: "stripe" });
    expect(eventsOf("refund")).toHaveLength(1);
  });

  it("records a refund only once when two clicks run in parallel", async () => {
    addOrder(paidOnline);
    hooks.beforeUpdate = () =>
      Object.assign(store.orders[0], { status: "refunded", refundMethod: "stripe" });
    await expect(
      transitionOrder("o1", { type: "refund", actor: "studio" })
    ).rejects.toEqual(code("order_changed"));
    expect(eventsOf("refund")).toHaveLength(0);
  });

  it("finds a missing charge through the PaymentIntent", async () => {
    addOrder({ ...paidOnline, stripeChargeId: null });
    stripe.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_1",
      status: "succeeded",
      latest_charge: "ch_9",
    });
    await transitionOrder("o1", { type: "refund", actor: "studio" });
    expect(stripe.refunds.create.mock.calls[0][0].charge).toBe("ch_9");
    expect(store.orders[0]).toMatchObject({ status: "refunded", stripeChargeId: "ch_9" });
  });

  it("says so when no online payment exists", async () => {
    addOrder({ ...paidOnline, stripeChargeId: null });
    await expect(
      transitionOrder("o1", { type: "refund", actor: "studio" })
    ).rejects.toEqual(code("refund_no_online_payment"));
    expect(store.orders[0].status).toBe("paid");
  });

  it("records a refund made outside Lumio only when told so", async () => {
    addOrder(paidOnline);
    await transitionOrder("o1", { type: "refund", actor: "studio", external: true });
    expect(stripe.refunds.create).not.toHaveBeenCalled();
    expect(store.orders[0]).toMatchObject({ status: "refunded", refundMethod: "external" });
    expect(eventsOf("refund")[0].data).toMatchObject({ external: true });
  });

  it("needs no Stripe call for an offline order", async () => {
    addOrder({
      status: "paid",
      paymentMode: "offline_invoice",
      stripePaymentIntentId: null,
      paidAt: new Date(),
    });
    await transitionOrder("o1", { type: "refund", actor: "studio" });
    expect(stripe.refunds.create).not.toHaveBeenCalled();
    expect(store.orders[0]).toMatchObject({ status: "refunded", refundMethod: "external" });
  });
});

describe("allowedTransitionsFor with an online payment that was not refunded", () => {
  const online = { paymentMode: "stripe_connect", paid: true, unrefundedCharge: true };

  it("offers refund instead of cancel", () => {
    expect(allowedTransitionsFor("paid", false, online)).toEqual([
      "mark_in_production",
      "refund",
    ]);
    expect(allowedTransitionsFor("in_production", false, online)).not.toContain("cancel");
  });

  it("keeps closed orders refundable", () => {
    expect(allowedTransitionsFor("cancelled", false, online)).toEqual(["refund"]);
    expect(allowedTransitionsFor("refunded", false, online)).toEqual(["refund"]);
  });

  it("covers an order that was switched to payment on delivery", () => {
    expect(
      allowedTransitionsFor("confirmed", false, { ...online, paymentMode: "cash_on_delivery" })
    ).toEqual(["mark_in_production", "refund"]);
  });
});

describe("createPaymentIntentForOrder", () => {
  it("cancels the new PaymentIntent when the order was closed meanwhile", async () => {
    addOrder({ stripePaymentIntentId: null });
    stripe.paymentIntents.create.mockResolvedValue({ id: "pi_new", client_secret: "s" });
    hooks.beforeUpdate = () => Object.assign(store.orders[0], { status: "cancelled" });
    await expect(createPaymentIntentForOrder("o1")).rejects.toEqual(code("order_changed"));
    expect(stripe.paymentIntents.cancel).toHaveBeenCalledWith("pi_new", undefined, onAccount);
  });

  it("never opens a second payment beside one that went through", async () => {
    addOrder();
    stripe.paymentIntents.retrieve.mockResolvedValue({ id: "pi_1", status: "succeeded" });
    await expect(createPaymentIntentForOrder("o1")).rejects.toEqual(
      code("online_payment_received")
    );
    expect(stripe.paymentIntents.create).not.toHaveBeenCalled();
  });
});

describe("disconnectAccount", () => {
  it.each([
    { status: "cancelled", stripeChargeId: "ch_1" },
    { status: "ready_for_pickup", stripeChargeId: "ch_1" },
  ])("keeps the account while a payment can still need a refund ($status)", async (order) => {
    addOrder(order);
    expect((await disconnectAccount("t1")).ok).toBe(false);
    expect(store.connect).toHaveLength(1);
  });

  it("lets go once everything is settled", async () => {
    addOrder({ status: "refunded", stripeChargeId: "ch_1", refundMethod: "stripe" });
    addOrder({ id: "o2", status: "cancelled" });
    expect((await disconnectAccount("t1")).ok).toBe(true);
    expect(store.connect).toHaveLength(0);
  });
});
