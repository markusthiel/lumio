/** Which shipping methods fit the delivery address of the checkout. */

/** The part of the checkout form (lib/print-checkout.ts) that matters here. */
interface DeliveryForm {
  shipToResidence: boolean;
  address: { countryCode: string };
  shippingAddress: { countryCode: string };
}

/** Country the prints go to, or null while its code is incomplete. */
export function deliveryCountry(f: DeliveryForm): string | null {
  const address = f.shipToResidence ? f.address : f.shippingAddress;
  const code = address.countryCode.trim().toUpperCase();
  return code.length === 2 ? code : null;
}

/** Whether a shipping method can be used for this delivery country. Mirrors
 *  priceCart() in apps/api/src/services/print/orders.ts, which decides. */
export function servesCountry(
  method: { isPickup: boolean; countries: string[] },
  country: string | null
): boolean {
  return (
    method.isPickup ||
    country === null ||
    method.countries.length === 0 ||
    method.countries.some((c) => c.toUpperCase() === country)
  );
}
