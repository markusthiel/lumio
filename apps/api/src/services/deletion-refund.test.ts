import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The refund for a studio whose owner asked for its deletion within 14 days
 * after the checkout. Money is involved, so these tests pin what is refunded
 * (the last payment of a subscription Lumio sold to this studio, only what is
 * left of it) and that no order of retries and parallel runs pays twice.
 *
 * Stripe is an in-memory fake: it keeps the state of charges and refunds and
 * replays the stored answer for a known idempotency key, like the real API.
 */

const TENANT = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";
const DAY = 86_400;
const CHECKOUT = Date.UTC(2026, 10, 1, 12) / 1000;

type Obj = Record<string, unknown>;
type Refund = {
  id: string;
  charge: string;
  amount: number;
  currency: string;
  status: string;
  failure_reason?: string;
  metadata: Record<string, string>;
};
const h = vi.hoisted(() => ({
  enabled: true,
  config: { BILLING_ENABLED: true, STRIPE_SECRET_KEY: "test" },
  subs: [] as Record<string, unknown>[],
  invoices: [] as Record<string, unknown>[],
  payments: [] as Record<string, unknown>[],
  charges: {} as Record<string, Record<string, unknown>>,
  refunds: [] as unknown[],
  balance: [] as { invoice: string | null; amount: number; currency: string; ending_balance: number; metadata: Record<string, string> }[],
  replies: new Map<string, () => unknown>(),
  creates: [] as { params: Record<string, unknown>; key: string }[],
  createStatus: "succeeded",
  failureReason: undefined as string | undefined,
  createError: null as null | (() => Error),
  customerError: null as Error | null,
  balanceError: null as Error | null,
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../config.js", () => ({ config: h.config }));
vi.mock("../logger.js", () => ({ logger: h.log }));
vi.mock("../db.js", () => ({ prisma: {} }));
vi.mock("./billing-archive.js", () => ({}));
vi.mock("./stripe-client.js", () => {
  const list = (rows: () => unknown[], error?: () => Error | null) =>
    async function* () {
      const e = error?.();
      if (e) throw e;
      yield* rows();
    };
  const missing = () => Object.assign(new Error("No such object"), { statusCode: 404, code: "resource_missing" });
  const stripe = {
    subscriptions: {
      list: (p: Obj) =>
        list(() => h.subs.filter((s) => s.customer === p.customer), () => h.customerError)(),
      retrieve: async (id: string) => {
        const sub = h.subs.find((s) => s.id === id);
        if (!sub) throw missing();
        return sub;
      },
    },
    invoices: {
      list: (p: Obj) =>
        list(() =>
          h.invoices
            .filter((i) => i.subscription === p.subscription && (!p.status || i.status === p.status))
            .sort((a, b) => (b.created as number) - (a.created as number))
        )(),
    },
    customers: {
      listBalanceTransactions: () => list(() => [...h.balance].reverse())(),
      createBalanceTransaction: async (_customer: string, p: Obj, opts: { idempotencyKey: string }) => {
        if (h.balanceError) throw h.balanceError;
        const known = h.replies.get(opts.idempotencyKey);
        if (known) return known();
        const last = h.balance.at(-1)?.ending_balance ?? 0;
        const t = { invoice: null, ...p, ending_balance: last + (p.amount as number) };
        h.balance.push(t as (typeof h.balance)[number]);
        h.replies.set(opts.idempotencyKey, () => t);
        return t;
      },
    },
    invoicePayments: {
      list: (p: Obj) =>
        list(() => h.payments.filter((x) => x.invoice === p.invoice && x.status === p.status))(),
    },
    paymentIntents: {
      retrieve: async (id: string) => ({ id, latest_charge: id.replace("pi_", "ch_") }),
    },
    charges: { retrieve: async (id: string) => ({ ...h.charges[id] }) },
    refunds: {
      list: (p: Obj) => list(() => (h.refunds as Refund[]).filter((r) => r.charge === p.charge))(),
      create: async (params: Obj, opts: { idempotencyKey: string }) => {
        h.creates.push({ params, key: opts.idempotencyKey });
        const known = h.replies.get(opts.idempotencyKey);
        if (known) return known();
        if (h.createError) throw h.createError();
        const used = (h.refunds as Refund[])
          .filter((r) => r.charge === params.charge && r.status !== "failed")
          .reduce((sum, r) => sum + r.amount, 0);
        const charge = h.charges[params.charge as string];
        if (used + (params.amount as number) > (charge.amount as number)) {
          throw invalid("charge_already_refunded");
        }
        const refund: Refund = {
          id: `re_${h.refunds.length + 1}`,
          charge: params.charge as string,
          amount: params.amount as number,
          currency: charge.currency as string,
          status: h.createStatus,
          failure_reason: h.failureReason,
          metadata: params.metadata as Record<string, string>,
        };
        h.refunds.push(refund);
        h.replies.set(opts.idempotencyKey, () => refund);
        return refund;
      },
    },
  };
  return { getStripe: () => stripe, isStripeEnabled: () => h.enabled };
});

import { findPaymentsToRefund, findUnknownSubscription, refundPayments } from "./deletion-refund.js";

function invalid(code?: string) {
  return Object.assign(new Error(code ?? "Charge is too old to be refunded"), {
    type: "StripeInvalidRequestError",
    statusCode: 400,
    code,
  });
}

function subscription(id: string, opts: Obj = {}) {
  h.subs.push({
    id,
    customer: "cus_1",
    created: CHECKOUT,
    status: "canceled",
    metadata: { lumio_tenant_id: TENANT },
    items: { data: [] },
    ...opts,
  });
}

/** An invoice paid with one charge ch_<n>. */
function paidInvoice(n: string, sub: string, amount: number, opts: Obj = {}) {
  h.invoices.push({
    id: `in_${n}`,
    subscription: sub,
    customer: "cus_1",
    status: "paid",
    created: CHECKOUT,
    amount_paid: amount,
    post_payment_credit_notes_amount: 0,
    currency: "eur",
    ...opts,
  });
  if (amount > 0) payment(n, `in_${n}`, amount);
}

function payment(n: string, invoice: string, amount: number) {
  h.payments.push({
    invoice,
    status: "paid",
    amount_paid: amount,
    payment: { type: "payment_intent", payment_intent: `pi_${n}` },
  });
  h.charges[`ch_${n}`] = {
    id: `ch_${n}`,
    status: "succeeded",
    disputed: false,
    amount,
    currency: "eur",
  };
}

function earlierRefund(charge: string, amount: number, opts: Partial<Refund> = {}) {
  h.refunds.push({
    id: `re_${h.refunds.length + 1}`, charge, amount, currency: "eur", status: "succeeded", metadata: {}, ...opts,
  });
}
const OURS = { lumio_reason: "studio_deletion", lumio_tenant_id: TENANT };

const studio = (requestedAt = CHECKOUT + 3 * DAY, opts: Obj = {}) => ({
  tenantId: TENANT,
  stripeCustomerId: "cus_1" as string | null,
  stripeSubscriptionId: "sub_1" as string | null,
  requestedAt: new Date(requestedAt * 1000),
  ...opts,
});
const find = (s = studio()) => findPaymentsToRefund(s);
async function run(s = studio()) {
  return refundPayments(TENANT, await findPaymentsToRefund(s));
}
const created = () => h.creates.map((c) => [c.params.charge, c.params.amount]);

beforeEach(() => {
  Object.assign(h, {
    enabled: true, subs: [], invoices: [], payments: [], charges: {}, refunds: [], creates: [], balance: [],
    createStatus: "succeeded", failureReason: undefined, createError: null, customerError: null, balanceError: null,
  });
  h.replies.clear();
  for (const f of Object.values(h.log)) f.mockReset();
});

/** Moves the customer balance; a negative amount is credit. */
function balance(amount: number, invoice: string | null = null, currency = "eur") {
  const last = h.balance.at(-1)?.ending_balance ?? 0;
  h.balance.push({ invoice, amount, currency, ending_balance: last + amount, metadata: {} });
}
const credit = () => 0 - (h.balance.at(-1)?.ending_balance ?? 0);

describe("credit from a change to a cheaper plan", () => {
  // Paid 200 for a year, then changed to monthly: Stripe keeps the rest of
  // the year as credit for the next invoices, also those of a new plan.
  beforeEach(() => {
    subscription("sub_1");
    paidInvoice("1", "sub_1", 20_000);
    paidInvoice("2", "sub_1", 0, { created: CHECKOUT + DAY });
  });

  it("takes the credit back with the refund: not both", async () => {
    balance(-18_000, "in_2");
    expect((await run()).refunds).toMatchObject([{ amount: 20_000 }]);
    expect(credit()).toBe(0);
    // Once, on every later run.
    await run();
    h.replies.clear();
    await run();
    expect(credit()).toBe(0);
    expect(created()).toEqual([["ch_1", 20_000]]);
  });

  it("refunds less if the credit was already spent elsewhere", async () => {
    balance(-18_000, "in_2");
    balance(5_000, "in_other");
    expect((await run()).refunds).toMatchObject([{ amount: 15_000 }]);
    expect(credit()).toBe(0);
    h.replies.clear();
    await run();
    expect(created()).toEqual([["ch_1", 15_000]]);
    expect(credit()).toBe(0);
  });

  it("leaves other credit alone", async () => {
    balance(-700);
    balance(-18_000, "in_2");
    balance(-300, "in_foreign");
    balance(-50, "in_2", "usd");
    h.balance.at(-1)!.ending_balance = -50;
    await run();
    expect(h.balance.at(-1)).toMatchObject({ amount: 18_000, currency: "eur" });
  });

  it("takes back no more than was refunded", async () => {
    balance(-21_000, "in_2");
    await run();
    h.replies.clear();
    await run();
    expect(credit()).toBe(1_000);
  });

  it("keeps the credit if the payment cannot be refunded", async () => {
    balance(-18_000, "in_2");
    h.charges.ch_1.disputed = true;
    await run();
    expect(credit()).toBe(18_000);
  });

  it("does not count credit in an invoice that was never paid as spent", async () => {
    // Changed on to a dearer plan; the card was declined.
    balance(-18_000, "in_2");
    balance(18_000, "in_3");
    paidInvoice("3", "sub_1", 0, { status: "open", created: CHECKOUT + 2 * DAY });
    expect((await run()).refunds).toMatchObject([{ amount: 20_000 }]);
  });

  it("refunds credit spent on another subscription that ends too", async () => {
    balance(-18_000, "in_2");
    subscription("sub_2", { created: CHECKOUT + DAY });
    paidInvoice("4", "sub_2", 2_000, { created: CHECKOUT + 2 * DAY });
    balance(18_000, "in_4");
    const { refunds } = await run();
    expect(refunds.map((r) => r.amount)).toEqual([20_000, 2_000]);
    expect(credit()).toBe(0);
  });

  it("counts credit spent on a new plan after the studio was taken back", async () => {
    balance(-18_000, "in_2");
    subscription("sub_2", { created: CHECKOUT + 4 * DAY });
    paidInvoice("4", "sub_2", 2_000, { created: CHECKOUT + 4 * DAY });
    balance(18_000, "in_4");
    const payments = await findPaymentsToRefund({ ...studio(), onlySubscriptions: ["sub_1"] });
    expect(payments).toMatchObject([{ subscriptionId: "sub_1", amount: 2_000 }]);
  });

  it("does not deduct a credit note twice", async () => {
    h.invoices[0].post_payment_credit_notes_amount = 3_000;
    balance(-3_000, "in_1");
    (h.balance[0] as Obj).type = "credit_note";
    expect((await run()).refunds).toMatchObject([{ amount: 17_000 }]);
    expect(credit()).toBe(3_000);
  });

  it("finishes a run that failed after the refund", async () => {
    balance(-18_000, "in_2");
    h.balanceError = new Error("Stripe is down");
    await expect(run()).rejects.toThrow("Stripe is down");
    h.balanceError = null;
    await run();
    expect(created()).toEqual([["ch_1", 20_000]]);
    expect(credit()).toBe(0);
  });
});

describe("which payment is refunded", () => {
  it("refunds the whole invoice, storage add-ons included", async () => {
    subscription("sub_1");
    paidInvoice("1", "sub_1", 2900);
    const r = await run();
    expect(r.refunds).toEqual([
      {
        refundId: "re_1", status: "succeeded", amount: 2900, currency: "eur",
        chargeId: "ch_1", invoiceId: "in_1", subscriptionId: "sub_1",
      },
    ]);
    expect(r.refused).toEqual([]);
    expect(h.creates[0].params).toMatchObject({
      charge: "ch_1", amount: 2900, metadata: OURS,
    });
    expect(h.log.info).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT, refundId: "re_1", amount: 2900, currency: "eur" }),
      expect.any(String)
    );
  });

  it("counts exactly 14 days after the checkout as in time, one second more not", async () => {
    subscription("sub_1");
    paidInvoice("1", "sub_1", 1000);
    expect(await find(studio(CHECKOUT + 14 * DAY))).toHaveLength(1);
    expect(await find(studio(CHECKOUT + 14 * DAY + 1))).toEqual([]);
  });

  it("refunds a checkout that was completed while the deletion was requested", async () => {
    subscription("sub_1");
    paidInvoice("1", "sub_1", 1000);
    expect(await find(studio(CHECKOUT - 60))).toHaveLength(1);
  });

  it("does not refund a renewal long after the checkout", async () => {
    subscription("sub_1");
    paidInvoice("1", "sub_1", 1000);
    paidInvoice("2", "sub_1", 1000, { created: CHECKOUT + 30 * DAY });
    expect(await find(studio(CHECKOUT + 31 * DAY))).toEqual([]);
  });

  it("also refunds everything charged after the request, when cancelling failed", async () => {
    subscription("sub_1");
    paidInvoice("1", "sub_1", 1000);
    paidInvoice("2", "sub_1", 1000, { created: CHECKOUT + 2 * DAY });
    paidInvoice("3", "sub_1", 1000, { created: CHECKOUT + 32 * DAY });
    paidInvoice("4", "sub_1", 1000, { created: CHECKOUT + 62 * DAY });
    await run();
    expect(created().map(([c]) => c).sort()).toEqual(["ch_2", "ch_3", "ch_4"]);
    h.replies.clear();
    expect((await run()).refunds).toHaveLength(3);
    expect(h.refunds).toHaveLength(3);
  });

  it("refunds the first payment after a trial if the deletion was requested before", async () => {
    subscription("sub_1");
    paidInvoice("0", "sub_1", 0);
    paidInvoice("1", "sub_1", 1000, { created: CHECKOUT + 14 * DAY + 5 });
    await run();
    expect(created()).toEqual([["ch_1", 1000]]);
  });

  it("does not refund later renewals of an older subscription", async () => {
    subscription("sub_1", { created: CHECKOUT - 20 * DAY });
    paidInvoice("1", "sub_1", 1000, { created: CHECKOUT + 10 * DAY });
    expect(await find()).toEqual([]);
  });

  it("counts from the checkout for a trial, not from its end", async () => {
    subscription("sub_1");
    paidInvoice("0", "sub_1", 0);
    paidInvoice("1", "sub_1", 1000, { created: CHECKOUT + 5 * DAY });
    // Trial ended early and paid on day 5.
    expect((await find(studio(CHECKOUT + 6 * DAY))).map((p) => p.invoiceId)).toEqual(["in_1"]);
    expect(await find(studio(CHECKOUT + 15 * DAY))).toEqual([]);
  });

  it("refunds only the last payment", async () => {
    subscription("sub_1");
    paidInvoice("1", "sub_1", 1000);
    paidInvoice("2", "sub_1", 9000, { created: CHECKOUT + DAY });
    await run();
    expect(created()).toEqual([["ch_2", 9000]]);
  });

  it("refunds the plan as well if storage packs were booked after it", async () => {
    const line = (proration: boolean, kind = "subscription_item_details") => ({
      parent: { [kind]: { proration } },
    });
    subscription("sub_1");
    paidInvoice("1", "sub_1", 1000, { lines: { data: [line(false)] } });
    paidInvoice("2", "sub_1", 1900, { created: CHECKOUT + 1, lines: { data: [line(true), line(false)] } });
    paidInvoice("3", "sub_1", 900, { created: CHECKOUT + 2, lines: { data: [line(true)] } });
    paidInvoice("4", "sub_1", 450, {
      created: CHECKOUT + DAY,
      lines: { data: [line(true, "invoice_item_details"), line(true)] },
    });
    await run();
    expect(created()).toEqual([["ch_2", 1900], ["ch_3", 900], ["ch_4", 450]]);
  });

  it("refunds nothing for invoices of 0, also not for open ones", async () => {
    subscription("sub_1");
    paidInvoice("1", "sub_1", 0);
    paidInvoice("2", "sub_1", 1000, { status: "open", created: CHECKOUT + 1 });
    expect(await find()).toEqual([]);
  });

  it("leaves other subscriptions of the same Stripe customer alone", async () => {
    subscription("sub_other", { metadata: { lumio_tenant_id: "another" } });
    subscription("sub_hosting", {
      metadata: {},
      items: { data: [{ price: { lookup_key: "hosting" } }] },
    });
    paidInvoice("1", "sub_other", 1000);
    paidInvoice("2", "sub_hosting", 1000);
    await run(studio(undefined, { stripeSubscriptionId: null }));
    expect(h.creates).toEqual([]);
  });

  it("judges each subscription by its own checkout", async () => {
    subscription("sub_old", { created: CHECKOUT - 200 * DAY });
    paidInvoice("0", "sub_old", 500, { created: CHECKOUT - 20 * DAY });
    subscription("sub_1");
    paidInvoice("1", "sub_1", 1000);
    subscription("sub_2", { created: CHECKOUT + 60 });
    paidInvoice("2", "sub_2", 1000);
    await run();
    expect(created()).toEqual([["ch_1", 1000], ["ch_2", 1000]]);
  });

  it("finds the stored subscription when the customer does not list it", async () => {
    subscription("sub_1", { customer: "cus_old" });
    paidInvoice("1", "sub_1", 1000);
    expect(await find()).toHaveLength(1);
    expect(await find(studio(undefined, { stripeCustomerId: null }))).toHaveLength(1);
  });

  it("refunds every charge of an invoice paid in parts", async () => {
    subscription("sub_1");
    paidInvoice("1", "sub_1", 0);
    h.invoices[0].amount_paid = 1000;
    payment("a", "in_1", 400);
    payment("b", "in_1", 600);
    await run();
    expect(created()).toEqual([["ch_a", 400], ["ch_b", 600]]);
  });

  it("asks Stripe nothing without billing, and nothing for a studio unknown to it", async () => {
    subscription("sub_1");
    paidInvoice("1", "sub_1", 1000);
    h.enabled = false;
    expect(await find()).toEqual([]);
    h.enabled = true;
    expect(await find(studio(undefined, { stripeCustomerId: null, stripeSubscriptionId: null }))).toEqual([]);
    h.subs = [];
    h.customerError = Object.assign(new Error("No such customer"), { code: "resource_missing" });
    expect(await find()).toEqual([]);
  });

  it("passes on other errors of Stripe", async () => {
    h.customerError = new Error("Stripe is down");
    await expect(find()).rejects.toThrow("Stripe is down");
  });
});

describe("findUnknownSubscription", () => {
  const lookup = (opts: Obj = {}) =>
    findUnknownSubscription({
      stripeSubscriptionId: "sub_1",
      subscriptionCreatedAt: new Date(CHECKOUT * 1000),
      requestedAt: new Date((CHECKOUT + 14 * DAY) * 1000),
      ...opts,
    });

  it("reports a studio that qualifies when Stripe does not know its subscription", async () => {
    expect(await lookup()).toEqual({ subscriptionId: "sub_1", reason: "subscription_unknown_to_stripe" });
    h.enabled = false;
    expect(await lookup()).toEqual({ subscriptionId: "sub_1", reason: "stripe_not_configured" });
  });

  it("reports nothing when Stripe knows it, or the studio does not qualify", async () => {
    expect(await lookup({ stripeSubscriptionId: null })).toBeNull();
    expect(await lookup({ subscriptionCreatedAt: null })).toBeNull();
    expect(await lookup({ requestedAt: new Date((CHECKOUT + 14 * DAY + 1) * 1000) })).toBeNull();
    subscription("sub_1");
    expect(await lookup()).toBeNull();
  });

  it("reports nothing without billing", async () => {
    h.enabled = false;
    h.config.BILLING_ENABLED = false;
    expect(await lookup()).toBeNull();
    h.config.BILLING_ENABLED = true;
  });
});

describe("what is left of the payment", () => {
  beforeEach(() => {
    subscription("sub_1");
    paidInvoice("1", "sub_1", 1000);
  });

  it("refunds only the rest after a partial refund", async () => {
    earlierRefund("ch_1", 300);
    await run();
    expect(created()).toEqual([["ch_1", 700]]);
  });

  it("does nothing when it was fully refunded by hand", async () => {
    earlierRefund("ch_1", 1000);
    expect(await run()).toEqual({ refunds: [], refused: [] });
    expect(h.creates).toEqual([]);
  });

  it("ignores failed refunds of others", async () => {
    earlierRefund("ch_1", 1000, { status: "failed" });
    await run();
    expect(created()).toEqual([["ch_1", 1000]]);
  });

  it("subtracts money given back with a credit note outside Stripe, also on a retry", async () => {
    h.invoices[0].amount_paid = 1500;
    payment("2", "in_1", 500);
    h.invoices[0].post_payment_credit_notes_amount = 300;
    await run();
    expect(created()).toEqual([["ch_1", 1000], ["ch_2", 200]]);
    await run();
    expect(h.creates).toHaveLength(2);
  });

  it("does not subtract a refund twice that also has a credit note", async () => {
    earlierRefund("ch_1", 300);
    h.invoices[0].post_payment_credit_notes_amount = 300;
    await run();
    expect(created()).toEqual([["ch_1", 700]]);
  });

  it("does not refund a disputed payment and does not fail", async () => {
    h.charges.ch_1.disputed = true;
    const r = await run();
    expect(h.creates).toEqual([]);
    expect(r.refused).toEqual([expect.objectContaining({ chargeId: "ch_1", amount: 1000, reason: "disputed" })]);
    expect(h.log.error).toHaveBeenCalled();
  });
});

describe("retries and parallel runs", () => {
  beforeEach(() => {
    subscription("sub_1");
    paidInvoice("1", "sub_1", 1000);
  });

  it("finds the refund of an earlier run and reports it again, without a second one", async () => {
    await run();
    h.replies.clear(); // Stripe has forgotten the idempotency key
    const r = await run();
    expect(r.refunds.map((x) => x.refundId)).toEqual(["re_1"]);
    expect(h.refunds).toHaveLength(1);
  });

  it("pays once when two instances looked at the same time", async () => {
    const [a, b] = await Promise.all([find(), find()]);
    const [ra, rb] = await Promise.all([refundPayments(TENANT, a), refundPayments(TENANT, b)]);
    expect(h.refunds).toHaveLength(1);
    expect(ra.refunds).toEqual(rb.refunds);
    expect(new Set(h.creates.map((c) => c.key)).size).toBe(1);
  });

  it("does not take the refund of a slower run for a refusal", async () => {
    const stale = await find();
    await run();
    h.replies.clear();
    await expect(refundPayments(TENANT, stale)).rejects.toThrow();
    expect(h.refunds).toHaveLength(1);
    expect((await run()).refunds).toHaveLength(1);
  });

  it("accepts a refund that Stripe has not completed yet", async () => {
    h.createStatus = "pending";
    expect((await run()).refunds[0].status).toBe("pending");
    expect((await run()).refunds[0].status).toBe("pending");
    expect(h.refunds).toHaveLength(1);
  });

  it.each([
    ["a network error", () => new Error("socket hang up")],
    ["a missing permission", () => Object.assign(new Error("no"), { type: "StripePermissionError", statusCode: 403 })],
    ["an empty Stripe balance", () => invalid("balance_insufficient")],
    ["an approval rule of the account", () => invalid("action_blocked")],
    ["an unavailable payment provider", () => invalid("payment_method_not_available")],
    ["an inactive capability", () => invalid("capability_not_active")],
    ["a payment method switched off in the account", () => invalid("payment_method_unactivated")],
    ["an expired platform key", () => invalid("platform_api_key_expired")],
    ["a publishable key", () => invalid("secret_key_required")],
    ["an account not activated yet", () => invalid("testmode_charges_only")],
    ["a processing error", () => invalid("processing_error")],
  ])("throws on %s and refunds on the next run", async (_name, error) => {
    h.createError = error;
    await expect(run()).rejects.toThrow();
    h.createError = null;
    expect((await run()).refunds).toHaveLength(1);
  });

  it("does not block for ever on a payment Stripe refuses to refund", async () => {
    h.createError = () => invalid();
    const r = await run();
    expect(r.refunds).toEqual([]);
    expect(r.refused[0]).toMatchObject({ chargeId: "ch_1", amount: 1000, currency: "eur" });
    expect(r.refused[0].reason).toContain("too old");
  });

  it("does not block when the payment is disputed at the last moment", async () => {
    h.createError = () => invalid("charge_disputed");
    expect((await run()).refused).toHaveLength(1);
  });

  it("gives up when the refund itself failed for good", async () => {
    h.createStatus = "failed";
    h.failureReason = "expired_or_canceled_card";
    expect((await run()).refused[0].reason).toContain("expired_or_canceled_card");
    expect((await run()).refused).toHaveLength(1);
    expect(h.refunds).toHaveLength(1);
  });

  it("tries again with a new key when it failed for lack of balance", async () => {
    h.createStatus = "failed";
    h.failureReason = "insufficient_funds";
    await expect(run()).rejects.toThrow("insufficient_funds");
    h.createStatus = "succeeded";
    expect((await run()).refunds).toHaveLength(1);
    expect(new Set(h.creates.map((c) => c.key)).size).toBe(2);
  });
});
