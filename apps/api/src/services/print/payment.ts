/**
 * Lumio API — Print-Payment-Service
 *
 * Erstellt Stripe-PaymentIntents fuer Print-Bestellungen im Connect-
 * Modell. Geld geht direkt an den Connected Account des Fotografen,
 * Lumio bekommt einen application_fee_amount-Anteil.
 *
 * Endkunden-Flow:
 *   1. Frontend ruft Order-Create-Endpoint (createOrder) — Order ist
 *      'pending_payment'
 *   2. Backend erstellt PaymentIntent, gibt client_secret zurueck
 *   3. Frontend bestaetigt Payment via Stripe.js (confirmPayment)
 *   4. Stripe Webhook payment_intent.succeeded → transitionOrder
 *      mark_paid → Mails an Endkunde + Studio
 */
import Stripe from "stripe";
import { prisma } from "../../db.js";
import { config } from "../../config.js";
import { logger } from "../../logger.js";
import { PrintOrderError } from "./order-error.js";

let _stripe: Stripe | null = null;
export function getStripe(): Stripe {
  if (_stripe) return _stripe;
  if (!config.STRIPE_SECRET_KEY) {
    throw new Error("STRIPE_SECRET_KEY not configured");
  }
  _stripe = new Stripe(config.STRIPE_SECRET_KEY, {
    apiVersion: "2025-01-27.acacia" as Stripe.LatestApiVersion,
  });
  return _stripe;
}

/** Erstellt einen PaymentIntent fuer eine bereits angelegte Print-Order
 *  im stripe_connect-Modus. Aktualisiert order.stripePaymentIntentId.
 *  Wirft wenn der Tenant keinen aktiven Connect-Account hat. */
export async function createPaymentIntentForOrder(
  orderId: string
): Promise<{ clientSecret: string; paymentIntentId: string }> {
  const order = await prisma.printOrder.findUnique({
    where: { id: orderId },
  });
  if (!order) throw new Error("Order nicht gefunden");
  if (order.paymentMode !== "stripe_connect") {
    throw new Error("Order ist nicht im stripe_connect-Modus");
  }
  if (order.status !== "pending_payment") {
    throw new Error(
      `Order im Status '${order.status}' — kein PaymentIntent moeglich`
    );
  }

  const connect = await prisma.tenantStripeConnect.findUnique({
    where: { tenantId: order.tenantId },
  });
  if (!connect || !connect.chargesEnabled) {
    throw new Error(
      "Tenant hat keinen aktiven Stripe-Connect-Account fuer Online-Zahlungen"
    );
  }

  // Idempotent: existiert schon ein PaymentIntent fuer diese Order?
  // (z.B. User hat Checkout neugeladen)
  if (order.stripePaymentIntentId) {
    const existing = await getStripe().paymentIntents.retrieve(
      order.stripePaymentIntentId,
      { stripeAccount: connect.stripeConnectedAccountId }
    );
    if (
      existing.status === "requires_payment_method" ||
      existing.status === "requires_confirmation" ||
      existing.status === "requires_action"
    ) {
      return {
        clientSecret: existing.client_secret!,
        paymentIntentId: existing.id,
      };
    }
    // Only a cancelled intent may be replaced. A second one beside a
    // payment that went through would let the customer pay twice.
    if (existing.status !== "canceled") throw paidMeanwhile(existing.status);
  }

  // Direct-Charge-Modell: PaymentIntent wird AUF dem Connected Account
  // erstellt (stripeAccount-Header). application_fee_amount fliesst
  // an die Plattform (Lumio).
  const intent = await getStripe().paymentIntents.create(
    {
      amount: order.totalCents,
      currency: order.currency.toLowerCase(),
      application_fee_amount:
        order.applicationFeeCents > 0
          ? order.applicationFeeCents
          : undefined,
      automatic_payment_methods: { enabled: true },
      metadata: {
        lumio_order_id: order.id,
        lumio_order_number: order.orderNumber,
        lumio_tenant_id: order.tenantId,
      },
      receipt_email: order.guestEmail,
      description: `Bestellung ${order.orderNumber}`,
    },
    { stripeAccount: connect.stripeConnectedAccountId }
  );

  const { count } = await prisma.printOrder.updateMany({
    where: { id: orderId, status: "pending_payment" },
    data: { stripePaymentIntentId: intent.id },
  });
  if (count === 0) {
    // Closed by the studio in the meantime: nobody may pay for it any more.
    await getStripe().paymentIntents.cancel(intent.id, undefined, {
      stripeAccount: connect.stripeConnectedAccountId,
    });
    throw new PrintOrderError(
      "order_changed",
      "Die Bestellung wurde inzwischen geaendert"
    );
  }

  return {
    clientSecret: intent.client_secret!,
    paymentIntentId: intent.id,
  };
}

function paidMeanwhile(intentStatus: string): PrintOrderError {
  return intentStatus === "processing"
    ? new PrintOrderError(
        "online_payment_processing",
        "Die Online-Zahlung des Kunden wird gerade verarbeitet"
      )
    : new PrintOrderError(
        "online_payment_received",
        "Der Kunde hat bereits online bezahlt"
      );
}

/** Request options for the studio's connected account, where the
 *  PaymentIntent, charge and refunds of the order live. An account connected
 *  after the order was made is not that account: it would only answer that
 *  it does not know the payment. */
export async function connectedAccountOptions(order: {
  tenantId: string;
  createdAt: Date;
}): Promise<{ stripeAccount: string }> {
  const connect = await prisma.tenantStripeConnect.findUnique({
    where: { tenantId: order.tenantId },
  });
  if (!connect || connect.createdAt > order.createdAt) {
    throw new PrintOrderError(
      "payment_account_missing",
      "Stripe-Connect-Account nicht gefunden"
    );
  }
  return { stripeAccount: connect.stripeConnectedAccountId };
}

/** Why an order cannot be paid through this installation, for good. */
export type StripeUnreachable =
  | "not_configured"
  | "resource_missing"
  | "account_invalid";

/**
 * Reads the PaymentIntent of an order. Two answers of Stripe are final: the
 * account does not know the intent, or this key has no access to the account
 * (after a switch between test and live keys, or when the account was closed
 * or disconnected). Without a key there is nobody to ask. The order must not
 * be stuck because of that. Every other error may go away and is thrown.
 */
export async function retrieveOrderIntent(
  order: { tenantId: string; createdAt: Date; stripePaymentIntentId: string | null },
  params?: Stripe.PaymentIntentRetrieveParams
): Promise<
  | { intent: Stripe.PaymentIntent; unreachable: null }
  | { intent: null; unreachable: StripeUnreachable }
> {
  if (!config.STRIPE_SECRET_KEY) {
    return { intent: null, unreachable: "not_configured" };
  }
  const opts = await connectedAccountOptions(order);
  try {
    const intent = await getStripe().paymentIntents.retrieve(
      order.stripePaymentIntentId!,
      params ?? {},
      opts
    );
    return { intent, unreachable: null };
  } catch (err) {
    const { code, statusCode } = err as { code?: unknown; statusCode?: unknown };
    if (
      (code === "resource_missing" && statusCode === 404) ||
      (code === "account_invalid" && statusCode === 403)
    ) {
      return { intent: null, unreachable: code };
    }
    throw err;
  }
}

function stripeErrorCode(err: unknown): string | undefined {
  const e = err as { code?: unknown; type?: unknown };
  if (typeof e?.code === "string") return e.code;
  return typeof e?.type === "string" ? e.type : undefined;
}

/**
 * Refunds the online payment of an order in full, on the connected account
 * (direct charge). Resolves only when Stripe reports the money as refunded;
 * everything else throws a PrintOrderError and the caller must leave the
 * order as it is. Safe to call again: refunds that exist already are
 * looked up first, so a repeated call confirms the earlier one.
 */
export async function refundStripeChargeForOrder(
  orderId: string
): Promise<{ refundId: string; chargeId: string }> {
  const order = await prisma.printOrder.findUnique({
    where: { id: orderId },
  });
  if (!order) throw new Error("Order nicht gefunden");
  const opts = await connectedAccountOptions(order);

  try {
    const stripe = getStripe();
    let chargeId = order.stripeChargeId;
    if (!chargeId && order.stripePaymentIntentId) {
      const intent = await stripe.paymentIntents.retrieve(
        order.stripePaymentIntentId,
        opts
      );
      if (intent.status === "succeeded") chargeId = idOf(intent.latest_charge);
    }
    if (!chargeId) {
      throw new PrintOrderError(
        "refund_no_online_payment",
        "Zu dieser Bestellung gibt es keine Online-Zahlung"
      );
    }

    const existing = await stripe.refunds.list(
      { charge: chargeId, limit: 100 },
      opts
    );
    const done = existing.data.filter((r) => r.status === "succeeded");
    if (done.reduce((sum, r) => sum + r.amount, 0) >= order.totalCents) {
      return { refundId: done[0].id, chargeId };
    }
    const pending = existing.data.find(
      (r) => r.status === "pending" || r.status === "requires_action"
    );
    if (pending) throw refundPending(pending.id);

    // Without an amount Stripe refunds what is left of the charge, and never
    // more than that. The key only merges a double click; it changes every
    // five minutes because Stripe also replays a stored *error* for a key,
    // which would block a retry after the studio has topped up its balance.
    const window = Math.floor(Date.now() / (5 * 60_000));
    const refund = await stripe.refunds.create(
      {
        charge: chargeId,
        // Give the platform fee back too. Only valid when one was charged.
        ...(order.applicationFeeCents > 0
          ? { refund_application_fee: true }
          : {}),
        metadata: {
          lumio_order_id: order.id,
          lumio_order_number: order.orderNumber,
        },
      },
      { ...opts, idempotencyKey: `print-refund-${order.id}-${chargeId}-${window}` }
    );
    if (refund.status === "succeeded") return { refundId: refund.id, chargeId };
    if (refund.status === "failed" || refund.status === "canceled") {
      throw new PrintOrderError(
        "refund_failed",
        "Stripe konnte die Erstattung nicht ausfuehren",
        refund.failure_reason ?? undefined
      );
    }
    throw refundPending(refund.id);
  } catch (err) {
    if (err instanceof PrintOrderError) throw err;
    logger.warn({ err, orderId }, "print.order.stripe_refund_failed");
    throw new PrintOrderError(
      "refund_failed",
      "Stripe hat die Erstattung abgelehnt",
      stripeErrorCode(err)
    );
  }
}

function refundPending(refundId: string): PrintOrderError {
  return new PrintOrderError(
    "refund_pending",
    "Stripe verarbeitet die Erstattung noch",
    undefined,
    refundId
  );
}

/** Stripe returns related objects as an id, or in full when expanded. */
export function idOf(ref: string | { id: string } | null | undefined): string | null {
  return typeof ref === "string" ? ref : (ref?.id ?? null);
}

/**
 * Cancels the open PaymentIntent of an order so it can no longer be paid
 * online — before the order leaves 'pending_payment' for any reason other
 * than that payment. Nothing to do when there is none or it is already
 * cancelled. Throws when the payment went through (or is processing) in the
 * meantime, or when Stripe did not confirm: the caller must leave the order
 * alone then. Returns the reason when the payment is out of reach for good;
 * the order may go on then, and its timeline should say so.
 */
export async function cancelPaymentIntentForOrder(
  orderId: string
): Promise<StripeUnreachable | null> {
  const order = await prisma.printOrder.findUnique({ where: { id: orderId } });
  if (!order?.stripePaymentIntentId) return null;

  try {
    const { intent, unreachable } = await retrieveOrderIntent(order);
    if (unreachable) {
      logger.warn({ orderId, unreachable }, "print.order.payment_unreachable");
      return unreachable;
    }
    if (intent.status === "canceled") return null;
    if (intent.status === "succeeded" || intent.status === "processing") {
      throw paidMeanwhile(intent.status);
    }
    await getStripe().paymentIntents.cancel(
      intent.id,
      undefined,
      await connectedAccountOptions(order)
    );
    return null;
  } catch (err) {
    if (err instanceof PrintOrderError) throw err;
    logger.warn({ err, orderId }, "print.order.payment_cancel_failed");
    throw new PrintOrderError(
      "payment_cancel_failed",
      "Die offene Online-Zahlung konnte bei Stripe nicht storniert werden"
    );
  }
}
