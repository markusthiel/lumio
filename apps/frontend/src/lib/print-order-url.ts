/**
 * Confirmation page of a print order. The order number alone is guessable,
 * so the URL carries the confirmation token the checkout returned (#134).
 */
export function printOrderConfirmationPath(
  slug: string,
  orderNumber: string,
  token: string
): string {
  return `/g/${encodeURIComponent(slug)}/print-shop/order/${encodeURIComponent(
    orderNumber
  )}?token=${encodeURIComponent(token)}`;
}
