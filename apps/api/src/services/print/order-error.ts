/**
 * An order action that was refused for a reason the studio should see. The
 * code is stable and translated by the frontend (apiError.<camelCase>);
 * the message is the fallback.
 */
export class PrintOrderError extends Error {
  constructor(
    readonly code:
      | "order_changed"
      | "online_payment_received"
      | "online_payment_processing"
      | "payment_cancel_failed"
      | "payment_account_missing"
      | "refund_failed"
      | "refund_pending"
      | "refund_no_online_payment",
    message: string,
    /** Stripe's own error code, for the order timeline. */
    readonly stripeCode?: string,
    /** The refund Stripe is still working on (refund_pending). */
    readonly refundId?: string
  ) {
    super(message);
    this.name = "PrintOrderError";
  }
}
