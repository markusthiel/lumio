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

/**
 * A cart that cannot be ordered as it is. The message may be shown to the
 * visitor. Every other error thrown while pricing or ordering is internal
 * and must not reach them.
 */
export class CartError extends Error {
  constructor(
    message: string,
    /** Stable code, translated by the frontend (apiError.<camelCase>). */
    readonly code?: "shipping_country_unsupported"
  ) {
    super(message);
    this.name = "CartError";
  }
}
