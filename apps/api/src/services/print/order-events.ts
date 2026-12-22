/** `buyerMail` on the 'created' event of an order whose buyer has not been
 *  written to: they get the order in writing once it is paid or accepted.
 *  Older orders do not have it. */
export const AFTER_PAYMENT = "after_payment";
