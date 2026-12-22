/**
 * Lumio API — bring print orders in line with their Stripe payment
 *
 * Normally the webhook (apps/worker/tasks/billing.py) records an online
 * payment. This is the second way, for events that never arrived and for
 * checkouts that were given up. It asks Stripe about one order and applies
 * the same rules as the worker:
 *
 *   - paid, order still waiting: the order becomes 'paid'.
 *   - paid, order no longer waiting: the charge is stored and a
 *     'late_payment' event makes it visible; the status stays, and the
 *     studio can refund it.
 *   - not paid: a waiting order expires after a week, a closed one gets its
 *     leftover PaymentIntent cancelled so nobody can pay it any more.
 *   - out of reach for good (see retrieveOrderIntent): treated as not paid.
 *
 * Used by the periodic sweeper (waiting orders) and by
 * scripts/print-payments-reconcile.ts (all orders).
 */
import type Stripe from "stripe";
import { prisma } from "../../db.js";
import { logger } from "../../logger.js";
import {
  cancelPaymentIntentForOrder,
  retrieveOrderIntent,
  type StripeUnreachable,
} from "./payment.js";
import { enqueuePrintRenders, sendOrderMails, transitionOrder } from "./orders.js";

const HOUR_MS = 60 * 60 * 1000;

/** An unpaid online order is given up after this. Long, because vouchers and
 *  bank transfers may be paid days after the checkout. */
export const UNPAID_ORDER_EXPIRY_MS = 7 * 24 * HOUR_MS;

/** Younger orders are still in the checkout; the webhook handles them. */
const MIN_AGE_MS = HOUR_MS;

/** The mail sweeper mails orders paid within the last 24 hours. Payments
 *  found later than this (one hour of margin) are not left to it. */
const MAIL_SWEEPER_REACH_MS = 23 * HOUR_MS;

export type ReconcileOutcome =
  | "paid"
  | "late_payment"
  | "already_refunded"
  | "expired"
  | "intent_cancelled"
  | "unreachable"
  | "open"
  | "unchanged";

export async function reconcileOrderPayment(
  orderId: string,
  now: Date = new Date()
): Promise<ReconcileOutcome> {
  const order = await prisma.printOrder.findUnique({ where: { id: orderId } });
  if (!order || order.stripeChargeId) return "unchanged";
  const waiting = order.status === "pending_payment";
  const expired =
    waiting && order.createdAt.getTime() < now.getTime() - UNPAID_ORDER_EXPIRY_MS;

  let intent: Stripe.PaymentIntent | null = null;
  let unreachable: StripeUnreachable | null = null;
  if (order.stripePaymentIntentId) {
    ({ intent, unreachable } = await retrieveOrderIntent(order, {
      expand: ["latest_charge"],
    }));
  }
  if (intent?.status === "succeeded") return recordPayment(order, intent, now);
  if (intent?.status === "processing") return "open";

  if (expired) {
    // Cancels the PaymentIntent first and refuses if it was paid just now.
    await transitionOrder(orderId, {
      type: "cancel",
      actor: "system",
      reason: "payment_timeout",
    });
    return "expired";
  }
  if (waiting) return "open";
  if (unreachable) return "unreachable";
  if (!intent || intent.status === "canceled") return "unchanged";
  await cancelPaymentIntentForOrder(orderId);
  return "intent_cancelled";
}

async function recordPayment(
  order: { id: string; status: string; paidAt: Date | null; totalCents: number; currency: string },
  intent: Stripe.PaymentIntent,
  now: Date
): Promise<ReconcileOutcome> {
  if (
    intent.amount_received !== order.totalCents ||
    intent.currency.toUpperCase() !== order.currency.toUpperCase()
  ) {
    throw new Error(
      `PaymentIntent ${intent.id}: amount or currency does not match the order`
    );
  }
  const charge = intent.latest_charge as Stripe.Charge;
  const paidAt = new Date(charge.created * 1000);
  const waiting = order.status === "pending_payment";
  const eventData = {
    stripePaymentIntentId: intent.id,
    chargeId: charge.id,
    trigger: "reconcile",
  };
  const mailedElsewhere = paidAt.getTime() > now.getTime() - MAIL_SWEEPER_REACH_MS;

  const events: Array<{ eventType: string; data: object }> = [];
  const data: Record<string, unknown> = {
    stripeChargeId: charge.id,
    paidAt: order.paidAt ?? paidAt,
  };
  if (charge.refunded) {
    data.refundMethod = "external";
    if (waiting) {
      data.status = "refunded";
      data.refundedAt = now;
      events.push({ eventType: "refund", data: { ...eventData, external: true } });
    }
  } else if (waiting) {
    data.status = "paid";
    events.push({ eventType: "mark_paid", data: eventData });
    if (!mailedElsewhere) {
      events.push({ eventType: "mails_sent_paid", data: { trigger: "reconcile" } });
    }
  } else {
    data.refundMethod = null;
    events.push({
      eventType: "late_payment",
      data: { ...eventData, orderStatus: order.status },
    });
  }

  const written = await prisma.$transaction(async (tx) => {
    // Only from the state that was read; the webhook may have been faster.
    const { count } = await tx.printOrder.updateMany({
      where: { id: order.id, status: order.status, stripeChargeId: null },
      data,
    });
    if (count === 0) return false;
    for (const e of events) {
      await tx.printOrderEvent.create({
        data: {
          printOrderId: order.id,
          eventType: e.eventType,
          actor: "system",
          data: e.data as never,
        },
      });
    }
    return true;
  });
  if (!written) return "unchanged";
  if (charge.refunded) return "already_refunded";
  if (!waiting) return "late_payment"; // mailed by the print mail sweeper

  enqueuePrintRenders(order.id);
  if (!mailedElsewhere) {
    // The studio has to know; a "payment received" mail to the customer
    // days or months later would only confuse.
    await sendOrderMails(order.id, "paid_studio").catch((err) =>
      logger.warn({ err, orderId: order.id }, "print.order.mail_failed")
    );
  }
  return "paid";
}

/** Run by the periodic sweeper: every online order still waiting for its
 *  payment. One failing order does not hold up the others; when Stripe
 *  cannot be reached at all the run stops and the next one tries again. */
export async function sweepOpenPrintPayments(now: Date = new Date()): Promise<void> {
  let after: string | null = null;
  for (;;) {
    const orders: Array<{ id: string }> = await prisma.printOrder.findMany({
      where: {
        status: "pending_payment",
        paymentMode: "stripe_connect",
        createdAt: { lt: new Date(now.getTime() - MIN_AGE_MS) },
        ...(after ? { id: { gt: after } } : {}),
      },
      select: { id: true },
      orderBy: { id: "asc" },
      take: 100,
    });
    for (const { id } of orders) {
      try {
        const outcome = await reconcileOrderPayment(id, now);
        if (outcome !== "open") {
          logger.info({ orderId: id, outcome }, "print.payment_sweep.updated");
        }
      } catch (err) {
        logger.warn({ err, orderId: id }, "print.payment_sweep.failed");
        if ((err as { type?: string }).type === "StripeConnectionError") return;
      }
    }
    if (orders.length < 100) return;
    after = orders[orders.length - 1].id;
  }
}
