/**
 * Lumio API — refund for an early studio deletion
 *
 * An owner who asks for the deletion of the studio within REFUND_WINDOW_DAYS
 * after the checkout gets the last payment of the subscription back, with
 * what was booked on top of it since (storage packs), and everything Stripe
 * charged for it after the request.
 *
 * findPaymentsToRefund only reads. refundPayments moves money: its caller
 * must have made sure first that the paid period ends with it (see
 * early-deletion-refund.ts).
 *
 * Changing to a cheaper plan leaves the rest of the payment as credit on the
 * customer's balance in Stripe, and that would pay for the next plan. So the
 * credit is taken back with the refund, and what was already spent of it is
 * not refunded.
 *
 * No double refund: what is left of a payment is worked out from the refunds
 * Stripe has, Lumio's own ones are recognised by their metadata, and the
 * idempotency key is the same for every run and API instance. Stripe forgets
 * keys after a day, so neither would be enough alone.
 */
import type Stripe from "stripe";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { idOf } from "./print/payment.js";
import { getStripe, isStripeEnabled } from "./stripe-client.js";
import { isLumioSubscription, isMissingInStripe } from "./stripe-service.js";

/** Days between checkout and deletion request in which the last payment is
 *  refunded. */
export const REFUND_WINDOW_DAYS = 14;
const WINDOW_SECONDS = REFUND_WINDOW_DAYS * 24 * 60 * 60;

/** Marks Lumio's own refunds in Stripe. */
const REASON = "studio_deletion";

export interface DeletionRefund {
  refundId: string;
  /** "pending" and "requires_action" are on their way: Stripe carries them
   *  out by itself and needs nothing from Lumio any more. */
  status: string | null;
  /** In Stripe's smallest unit of the currency. */
  amount: number;
  currency: string;
  chargeId: string;
  invoiceId: string;
  subscriptionId: string;
}

/** Money the owner should have got back but will not. Without a payment if
 *  Stripe could not be asked for it. */
export interface RefusedRefund {
  subscriptionId: string;
  reason: string;
  amount?: number;
  currency?: string;
  chargeId?: string;
  invoiceId?: string;
}

export interface PaymentToRefund {
  subscriptionId: string;
  invoice: Stripe.Invoice;
  invoiceId: string;
  chargeId: string;
  currency: string;
  /** What is left to refund; 0 if an earlier run did it. */
  amount: number;
  /** Refunds of earlier runs. */
  refunds: DeletionRefund[];
  /** Earlier refunds that failed; a new attempt needs a new key. */
  failedAttempts: number;
  /** Credit from this payment that was already spent, so not refunded. */
  spentCredit: number;
  credit: CreditSource;
  /** Why this payment cannot be refunded, for good. */
  refusedReason: string | null;
}

/**
 * The payments to refund for a deletion requested at requestedAt. For each
 * subscription Lumio sold to this studio at most 14 days before (Stripe's
 * `created`: for a trial that is the sign-up, not the end of the trial): the
 * last invoice before the request that was paid with money, the one before it
 * as well if it was only for something on top, and every later one. Those should not exist, because the request cancels the subscription,
 * but Stripe goes on charging while the cancellation fails.
 */
export async function findPaymentsToRefund(studio: {
  tenantId: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  requestedAt: Date;
  /** Of these only: the studio may pay for a new plan by now. */
  onlySubscriptions?: string[];
}): Promise<PaymentToRefund[]> {
  if (!isStripeEnabled()) return [];
  const stripe = getStripe();
  const invoices: { subscriptionId: string; invoice: Stripe.Invoice }[] = [];
  const invoiceIds = new Set<string>();
  for (const sub of await lumioSubscriptions(stripe, studio)) {
    if (!isInWindow(sub.created * 1000, studio.requestedAt)) continue;
    if (studio.onlySubscriptions && !studio.onlySubscriptions.includes(sub.id)) continue;
    const before: Stripe.Invoice[] = [];
    // Unpaid ones too: credit in them was not used for anything.
    for await (const invoice of stripe.invoices.list({ subscription: sub.id, limit: 100 })) {
      invoiceIds.add(invoice.id!);
      if (invoice.status !== "paid" || invoice.amount_paid <= 0) continue;
      if (invoice.created * 1000 > studio.requestedAt.getTime()) {
        invoices.push({ subscriptionId: sub.id, invoice });
      } else before.push(invoice);
    }
    before.sort((a, b) => b.created - a.created);
    for (const invoice of before) {
      invoices.push({ subscriptionId: sub.id, invoice });
      if (!isOnTop(invoice)) break;
    }
  }
  if (invoices.length === 0) return [];

  invoices.sort((a, b) => a.invoice.created - b.invoice.created);
  const found: PaymentToRefund[] = [];
  const credit = { customer: invoices[0].invoice.customer, currency: invoices[0].invoice.currency, invoiceIds };
  let { spent } = await readCredit(stripe, studio.tenantId, credit);
  for (const { subscriptionId, invoice } of invoices) {
    const paid = Math.max(0, invoice.amount_paid - invoice.post_payment_credit_notes_amount);
    const spentCredit = invoice.currency === credit.currency ? Math.min(spent, paid) : 0;
    spent -= spentCredit;
    const payments = await readPayments(stripe, studio.tenantId, subscriptionId, invoice, spentCredit);
    found.push(...payments.map((p) => ({ ...p, credit })));
  }
  return found;
}

/**
 * Subscriptions with a payment on its way that findPaymentsToRefund cannot see
 * yet: a bank debit takes days, and its invoice is open until then. Ask this
 * first: a debit that arrives in between is then looked at again.
 */
export async function findPaymentsInProgress(studio: {
  tenantId: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  requestedAt: Date;
}): Promise<string[]> {
  if (!isStripeEnabled()) return [];
  const stripe = getStripe();
  const found: string[] = [];
  for (const sub of await lumioSubscriptions(stripe, studio)) {
    if (!isInWindow(sub.created * 1000, studio.requestedAt)) continue;
    for await (const invoice of stripe.invoices.list({
      subscription: sub.id,
      status: "open",
      limit: 100,
    })) {
      for await (const p of stripe.invoicePayments.list({ invoice: invoice.id!, limit: 100 })) {
        const intentId = idOf(p.payment.payment_intent);
        if (!intentId) continue;
        if ((await stripe.paymentIntents.retrieve(intentId)).status === "processing") {
          found.push(sub.id);
        }
      }
    }
  }
  return found;
}

/** Throws if Stripe cannot be asked about these subscriptions. No payments
 *  found would otherwise look as if nothing were owed any more. */
export async function requireKnownSubscriptions(ids: string[]): Promise<void> {
  if (!isStripeEnabled()) throw new Error("no Stripe key is set");
  for (const id of ids) {
    try {
      await getStripe().subscriptions.retrieve(id);
    } catch (err) {
      if (!isMissingInStripe(err)) throw err;
      throw new Error(`Stripe does not know ${id}: is the key of another account?`);
    }
  }
}

/** An invoice within a paid period, for example for storage packs: only
 *  prorated amounts. The period itself was paid with an earlier one. */
function isOnTop(invoice: Stripe.Invoice): boolean {
  const lines = invoice.lines?.data ?? [];
  return (
    lines.length > 0 &&
    lines.every(
      ({ parent }) =>
        (parent?.subscription_item_details ?? parent?.invoice_item_details)?.proration === true
    )
  );
}

function isInWindow(checkoutMs: number, requestedAt: Date): boolean {
  return requestedAt.getTime() <= checkoutMs + WINDOW_SECONDS * 1000;
}

/**
 * A subscription that qualifies by Lumio's own data, but that Stripe cannot
 * be asked about: the key is missing, or belongs to another account. The
 * deletion goes on all the same, so somebody has to know that the owner may
 * be owed money.
 */
export async function findUnknownSubscription(studio: {
  stripeSubscriptionId: string | null;
  subscriptionCreatedAt: Date | null;
  requestedAt: Date;
}): Promise<RefusedRefund | null> {
  const { stripeSubscriptionId: subscriptionId, subscriptionCreatedAt } = studio;
  if (
    !config.BILLING_ENABLED ||
    !subscriptionId ||
    !subscriptionCreatedAt ||
    !isInWindow(subscriptionCreatedAt.getTime(), studio.requestedAt)
  ) {
    return null;
  }
  if (!isStripeEnabled()) return { subscriptionId, reason: "stripe_not_configured" };
  try {
    await getStripe().subscriptions.retrieve(subscriptionId);
    return null;
  } catch (err) {
    if (!isMissingInStripe(err)) throw err;
    return { subscriptionId, reason: "subscription_unknown_to_stripe" };
  }
}

async function lumioSubscriptions(
  stripe: Stripe,
  studio: {
    tenantId: string;
    stripeCustomerId: string | null;
    stripeSubscriptionId: string | null;
  }
): Promise<Stripe.Subscription[]> {
  const { tenantId, stripeCustomerId, stripeSubscriptionId: storedId } = studio;
  const subs = new Map<string, Stripe.Subscription>();
  if (stripeCustomerId) {
    try {
      for await (const s of stripe.subscriptions.list({
        customer: stripeCustomerId,
        status: "all",
        limit: 100,
      })) {
        if (isLumioSubscription(s, tenantId, storedId)) subs.set(s.id, s);
      }
    } catch (err) {
      if (!isMissingInStripe(err)) throw err;
    }
  }
  if (storedId && !subs.has(storedId)) {
    try {
      subs.set(storedId, await stripe.subscriptions.retrieve(storedId));
    } catch (err) {
      if (!isMissingInStripe(err)) throw err;
    }
  }
  return [...subs.values()];
}

/** Where credit from the payments of a studio is found. */
interface CreditSource {
  customer: Stripe.Invoice["customer"];
  currency: string;
  /** All invoices of the subscriptions that end. */
  invoiceIds: Set<string>;
}

/**
 * The credit these invoices left on the customer's balance: what of it is
 * still there, what was spent on something else, and what earlier runs took
 * back. In Stripe a credit is negative. Other credit counts as spent first.
 */
async function readCredit(
  stripe: Stripe,
  tenantId: string,
  { customer, currency, invoiceIds }: CreditSource
): Promise<{ unused: number; spent: number; taken: number }> {
  const customerId = idOf(customer);
  let left = 0;
  let taken = 0;
  let balance: number | null = null;
  try {
    if (customerId) {
      // Newest first.
      for await (const t of stripe.customers.listBalanceTransactions(customerId, { limit: 100 })) {
        if (t.currency !== currency) continue;
        balance ??= t.ending_balance;
        const invoiceId = typeof t.invoice === "string" ? t.invoice : t.invoice?.id;
        // A credit note already lowers what is refunded of its invoice.
        if (invoiceId && invoiceIds.has(invoiceId) && t.type !== "credit_note") left -= t.amount;
        if (
          t.metadata?.lumio_reason === REASON &&
          t.metadata.lumio_tenant_id === tenantId
        ) {
          left -= t.amount;
          taken += t.amount;
        }
      }
    }
  } catch (err) {
    // The customer was deleted, and the balance with it.
    if (!isMissingInStripe(err)) throw err;
  }
  left = Math.max(0, left);
  const unused = Math.min(left, Math.max(0, -(balance ?? 0)));
  return { unused, spent: left - unused, taken };
}

/** Takes the credit back that belongs to refunded payments, never more than
 *  was refunded. Runs after the refund: a refused one leaves the credit. */
async function takeBackCredit(
  tenantId: string,
  credit: CreditSource,
  refunded: number
): Promise<void> {
  const stripe = getStripe();
  const { unused, taken } = await readCredit(stripe, tenantId, credit);
  const amount = Math.min(unused, refunded - taken);
  if (amount <= 0) return;
  const { currency } = credit;
  await stripe.customers.createBalanceTransaction(
    idOf(credit.customer)!,
    {
      amount,
      currency,
      description: "Credit of a refunded subscription",
      metadata: { lumio_reason: REASON, lumio_tenant_id: tenantId },
    },
    { idempotencyKey: `deletion-credit-${tenantId}-${taken}` }
  );
  logger.info({ tenantId, amount, currency }, "deletion-refund: credit taken back");
}

/** The charges that paid an invoice (usually one), with what is left of them. */
async function readPayments(
  stripe: Stripe,
  tenantId: string,
  subscriptionId: string,
  invoice: Stripe.Invoice,
  spentCredit: number
): Promise<Omit<PaymentToRefund, "credit">[]> {
  const invoiceId = invoice.id!;
  const charges: { charge: Stripe.Charge; unrefunded: number; own: Stripe.Refund[] }[] = [];
  for await (const p of stripe.invoicePayments.list({
    invoice: invoiceId,
    status: "paid",
    limit: 100,
  })) {
    let chargeId = idOf(p.payment.charge);
    const intentId = idOf(p.payment.payment_intent);
    if (!chargeId && intentId) {
      chargeId = idOf((await stripe.paymentIntents.retrieve(intentId)).latest_charge);
    }
    if (!chargeId) continue; // not paid through Stripe
    const charge = await stripe.charges.retrieve(chargeId);
    if (charge.status !== "succeeded") continue;
    let unrefunded = p.amount_paid ?? 0;
    const own: Stripe.Refund[] = [];
    for await (const refund of stripe.refunds.list({ charge: chargeId, limit: 100 })) {
      if (!hasFailed(refund)) unrefunded -= refund.amount;
      if (
        refund.metadata?.lumio_reason === REASON &&
        refund.metadata.lumio_tenant_id === tenantId
      ) {
        own.push(refund);
      }
    }
    charges.push({ charge, unrefunded, own });
  }

  // A credit note can also give money back outside Stripe.
  let left = invoice.amount_paid - invoice.post_payment_credit_notes_amount - spentCredit;
  for (const { own } of charges) {
    for (const refund of own) if (!hasFailed(refund)) left -= refund.amount;
  }

  const payments: Omit<PaymentToRefund, "credit">[] = [];
  for (const { charge, unrefunded, own } of charges) {
    const amount = Math.max(0, Math.min(unrefunded, left));
    left -= amount;
    const ids = { chargeId: charge.id, invoiceId, subscriptionId };
    const refunds = own
      .filter((r) => !hasFailed(r))
      .map((r) => ({ ...describeRefund(r), ...ids }));
    if (amount === 0 && refunds.length === 0) continue;
    const failed = own.filter(hasFailed);
    const final = failed.find((r) => !canTryAgain(r));
    payments.push({
      ...ids,
      invoice,
      currency: charge.currency,
      amount,
      refunds,
      failedAttempts: failed.length,
      spentCredit,
      refusedReason: charge.disputed ? "disputed" : final ? failureText(final) : null,
    });
  }
  return payments;
}

/** Whether this payment still needs a refund that Stripe may carry out. */
export function needsRefund(p: PaymentToRefund): boolean {
  return p.amount > 0 && !p.refusedReason;
}

/**
 * Refunds what findPaymentsToRefund found. Returns all refunds made for this
 * deletion, those of earlier runs included, and the payments Stripe refuses
 * to refund for good: these must not keep the studio from being deleted.
 * Every other failure is thrown; calling again continues where it stopped.
 */
export async function refundPayments(
  tenantId: string,
  payments: PaymentToRefund[]
): Promise<{ refunds: DeletionRefund[]; refused: RefusedRefund[] }> {
  const refunds: DeletionRefund[] = [];
  const refused: RefusedRefund[] = [];
  for (const payment of payments) {
    refunds.push(...payment.refunds);
    if (payment.amount === 0) continue;
    const { chargeId, invoiceId, subscriptionId, amount, currency } = payment;
    const result = needsRefund(payment)
      ? await createRefund(tenantId, payment)
      : payment.refusedReason!;
    if (typeof result !== "string") {
      refunds.push(result);
      logger.info({ tenantId, ...result }, "deletion-refund: refunded");
      continue;
    }
    const refusal = { amount, currency, chargeId, invoiceId, subscriptionId, reason: result };
    refused.push(refusal);
    logger.error({ tenantId, ...refusal }, "deletion-refund: payment cannot be refunded");
  }
  const credit = payments[0]?.credit;
  if (credit) {
    const refunded = refunds
      .filter((r) => r.currency === credit.currency)
      .reduce((sum, r) => sum + r.amount, 0);
    await takeBackCredit(tenantId, credit, refunded);
  }
  return { refunds, refused };
}

/** The refund, or why Stripe will never make it. */
async function createRefund(
  tenantId: string,
  payment: PaymentToRefund
): Promise<DeletionRefund | string> {
  const { chargeId, invoiceId, subscriptionId, amount } = payment;
  const stripe = getStripe();
  let refund: Stripe.Refund;
  try {
    refund = await stripe.refunds.create(
      {
        charge: chargeId,
        amount,
        reason: "requested_by_customer",
        metadata: {
          lumio_reason: REASON,
          lumio_tenant_id: tenantId,
          lumio_invoice_id: invoiceId,
        },
      },
      {
        idempotencyKey: `deletion-refund-${tenantId}-${chargeId}-${payment.failedAttempts}`,
      }
    );
  } catch (err) {
    if (!isFinalRefusal(err)) throw err;
    // Not a refusal if somebody else refunded in the meantime: the next run
    // starts from what is left then.
    const now = (await readPayments(stripe, tenantId, subscriptionId, payment.invoice, payment.spentCredit)).find(
      (p) => p.chargeId === chargeId
    );
    if (now?.amount !== amount) throw err;
    const { code, message } = err as { code?: string; message: string };
    return code ? `${code}: ${message}` : message;
  }
  if (hasFailed(refund)) {
    if (canTryAgain(refund)) throw new Error(`Refund ${failureText(refund)}`);
    return failureText(refund);
  }
  return { ...describeRefund(refund), chargeId, invoiceId, subscriptionId };
}

function describeRefund(r: Stripe.Refund) {
  return { refundId: r.id, status: r.status, amount: r.amount, currency: r.currency };
}

function hasFailed(r: Stripe.Refund): boolean {
  return r.status === "failed" || r.status === "canceled";
}

/** Only an empty Stripe balance can be fixed; the others stay as they are.
 *  Card refunds do not fail for that at once: Stripe keeps them pending. */
function canTryAgain(r: Stripe.Refund): boolean {
  return r.failure_reason === "insufficient_funds";
}

function failureText(r: Stripe.Refund): string {
  return `${r.id} ${r.status}: ${r.failure_reason ?? "unknown"}`;
}

/** Invalid requests that can work later, or after a change in the account. */
const TEMPORARY_CODES = new Set([
  "action_blocked",
  "anomalous_money_movement_request",
  "balance_insufficient",
  "capability_not_active",
  "idempotency_key_in_use",
  "inactive_api_operation_confirmation_required",
  "insufficient_funds",
  "livemode_mismatch",
  "lock_timeout",
  "payment_method_not_available",
  "payment_method_unactivated",
  "platform_api_key_expired",
  "processing_error",
  "rate_limit",
  "secret_key_required",
  "testmode_charges_only",
]);

/**
 * Whether Stripe will refuse this refund every time: the payment is disputed,
 * too old, or its method has no refunds. There is no complete list of codes
 * for that, some errors have none. Network, server, permission and key
 * problems have other error types.
 */
function isFinalRefusal(err: unknown): boolean {
  const { type, code } = err as { type?: string; code?: string };
  return type === "StripeInvalidRequestError" && !TEMPORARY_CODES.has(code ?? "");
}
