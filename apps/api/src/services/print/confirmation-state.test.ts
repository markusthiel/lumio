import { beforeEach, describe, expect, it, vi } from "vitest";

/** What the confirmation page may say about payment and mails. */

const canSendExternalMail = vi.hoisted(() => vi.fn());
const retrieveOrderIntent = vi.hoisted(() => vi.fn());
vi.mock("../outbound-mail-gate.js", () => ({ canSendExternalMail }));
vi.mock("./payment.js", () => ({ retrieveOrderIntent }));

import { confirmationState } from "./confirmation-state.js";

const FAILED = { eventType: "payment_failed", data: { reason: "x" } };
const created = (data: object = {}) => ({ eventType: "created", data });
const order = (over: object = {}) =>
  ({
    tenantId: "t1",
    paymentMode: "stripe_connect",
    status: "pending_payment",
    paidAt: null,
    createdAt: new Date(),
    stripePaymentIntentId: "pi_1",
    events: [created({ buyerMail: "after_payment" })],
    ...over,
  }) as Parameters<typeof confirmationState>[0];

beforeEach(() => {
  canSendExternalMail.mockReset().mockResolvedValue(true);
  retrieveOrderIntent.mockReset();
});

describe("buyerMail", () => {
  it("is true when a mail went out or will come", async () => {
    const invoice = order({ paymentMode: "offline_invoice", events: [created()] });
    expect((await confirmationState(invoice)).buyerMail).toBe(true);
    expect((await confirmationState(order())).buyerMail).toBe(true);
  });

  it("is false for a withheld mail and for studios that may not send any", async () => {
    const withheld = order({ paymentMode: "offline_invoice" });
    expect((await confirmationState(withheld)).buyerMail).toBe(false);
    expect(
      (await confirmationState({ ...withheld, paidAt: new Date() })).buyerMail
    ).toBe(true);
    canSendExternalMail.mockResolvedValue(false);
    expect((await confirmationState(order())).buyerMail).toBe(false);
  });
});

describe("paymentFailed", () => {
  const failed = async (over: object = {}) =>
    (await confirmationState(order(over))).paymentFailed;

  it("does not ask Stripe about an order without a failed attempt", async () => {
    expect(await failed()).toBe(false);
    expect(await failed({ paidAt: new Date(), events: [FAILED] })).toBe(false);
    expect(retrieveOrderIntent).not.toHaveBeenCalled();
  });

  it("is true once the last attempt failed, false while one is under way", async () => {
    const answer = (status: string) =>
      retrieveOrderIntent.mockResolvedValue({ intent: { status }, unreachable: null });
    answer("requires_payment_method");
    expect(await failed({ events: [FAILED] })).toBe(true);
    for (const status of ["processing", "succeeded"]) {
      answer(status);
      expect(await failed({ events: [FAILED] })).toBe(false);
    }
  });

  it("is true for an unpaid order that was closed, and never breaks the page", async () => {
    expect(await failed({ status: "cancelled" })).toBe(true);
    expect(await failed({ status: "cancelled", paymentMode: "offline_invoice" })).toBe(false);
    retrieveOrderIntent.mockRejectedValue(new Error("stripe is away"));
    expect(await failed({ events: [FAILED] })).toBe(false);
  });
});
