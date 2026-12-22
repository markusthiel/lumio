import type { GalleryPrintOrder } from "@/lib/api";

/** Text on the confirmation page about payment and what comes next. It must
 *  not call an order paid before it is, or promise a mail nobody sends. */
export function orderStatusKey(
  order: Pick<
    GalleryPrintOrder,
    "paymentMode" | "paidAt" | "paymentFailed" | "buyerMail"
  >
): string {
  if (order.paymentMode === "offline_invoice") {
    return order.buyerMail ? "orderPage.invoiceComing" : "orderPage.invoiceNoMail";
  }
  if (order.paidAt) return "orderPage.paymentReceived";
  if (order.paymentMode === "cash_on_delivery") return "orderPage.payOnDelivery";
  if (order.paymentFailed) return "orderPage.paymentFailed";
  return order.buyerMail
    ? "orderPage.paymentConfirming"
    : "orderPage.paymentConfirmingNoMail";
}
