import { logger } from "../../logger.js";
import { canSendExternalMail } from "../outbound-mail-gate.js";
import { AFTER_PAYMENT } from "./order-events.js";
import { retrieveOrderIntent } from "./payment.js";

interface ConfirmedOrder {
  tenantId: string;
  paymentMode: string;
  status: string;
  paidAt: Date | null;
  createdAt: Date;
  stripePaymentIntentId: string | null;
  /** At least 'created' and 'payment_failed'. */
  events: Array<{ eventType: string; data: unknown }>;
}

/** What the confirmation page may tell the buyer beyond the order itself. */
export async function confirmationState(order: ConfirmedOrder): Promise<{
  /** A mail with the order went out, or will once an online order is paid. */
  buyerMail: boolean;
  /** The online payment did not go through and none is under way. */
  paymentFailed: boolean;
}> {
  const online = order.paymentMode === "stripe_connect";
  const withheld =
    !online &&
    !order.paidAt &&
    order.events.some(
      (e) =>
        e.eventType === "created" &&
        (e.data as { buyerMail?: unknown } | null)?.buyerMail === AFTER_PAYMENT
    );
  return {
    buyerMail: !withheld && (await canSendExternalMail(order.tenantId)),
    paymentFailed: online && !order.paidAt && (await paymentFailed(order)),
  };
}

async function paymentFailed(order: ConfirmedOrder): Promise<boolean> {
  if (order.status !== "pending_payment") return true;
  // A failed attempt may have been followed by one that is still being
  // processed (bank debits take days). Only Stripe knows, and is asked only
  // when there was a failure.
  if (!order.events.some((e) => e.eventType === "payment_failed")) return false;
  try {
    const { intent } = await retrieveOrderIntent(order);
    return (
      intent?.status === "requires_payment_method" || intent?.status === "canceled"
    );
  } catch (err) {
    logger.warn({ err }, "print.confirmation.payment_state_failed");
    return false;
  }
}
