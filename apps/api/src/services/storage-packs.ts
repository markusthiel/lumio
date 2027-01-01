/**
 * Lumio API — storage packs of a running Stripe subscription.
 *
 * A pack is a second item of the subscription; its quantity is the number of
 * packs. Stripe wants all items of a subscription to have the same interval,
 * so a plan change between monthly and yearly takes the packs along
 * (packsForInterval).
 */
import type Stripe from "stripe";
import { storagePackLookupKey } from "./plans.js";

/** More than this is a matter for a conversation, not for a button. */
export const MAX_STORAGE_PACKS = 50;

type Interval = "monthly" | "yearly";

export class StoragePackPriceMissing extends Error {}

export function findPackItem(sub: Stripe.Subscription): Stripe.SubscriptionItem | null {
  return (
    sub.items?.data.find((i) => i.price.lookup_key?.startsWith("storage_pack_")) ?? null
  );
}

async function packPriceId(stripe: Stripe, interval: Interval): Promise<string> {
  const key = storagePackLookupKey(interval);
  const found = await stripe.prices.list({ lookup_keys: [key], active: true, limit: 1 });
  const id = found.data[0]?.id;
  if (!id) throw new StoragePackPriceMissing(`no active Stripe price ${key}`);
  return id;
}

/** What to add to a plan change so that booked packs get its interval. */
export async function packsForInterval(
  stripe: Stripe,
  sub: Stripe.Subscription,
  interval: Interval
): Promise<Stripe.SubscriptionUpdateParams.Item[]> {
  const item = findPackItem(sub);
  if (!item || item.price.lookup_key === storagePackLookupKey(interval)) return [];
  return [{ id: item.id, price: await packPriceId(stripe, interval) }];
}

/**
 * Sets the number of packs. More packs are charged at once, for the rest of
 * the period: on a yearly subscription the next invoice can be a year away.
 * If that payment fails, Stripe refuses the whole change (status 402).
 * Fewer packs give a credit for the next invoice.
 */
export async function setStoragePacks(
  stripe: Stripe,
  sub: Stripe.Subscription,
  packs: number
): Promise<{ itemId: string | null; previous: number }> {
  const item = findPackItem(sub);
  const previous = item?.quantity ?? 0;
  if (packs === previous) return { itemId: item?.id ?? null, previous };

  const plan = sub.items.data.find((i) => i.price.lookup_key?.startsWith("plan_"));
  const interval: Interval = plan?.price.recurring?.interval === "year" ? "yearly" : "monthly";
  const change: Stripe.SubscriptionUpdateParams.Item = !item
    ? { price: await packPriceId(stripe, interval), quantity: packs }
    : packs === 0
      ? { id: item.id, deleted: true }
      : { id: item.id, quantity: packs };
  const updated = await stripe.subscriptions.update(sub.id, {
    items: [change],
    ...(packs > previous
      ? { proration_behavior: "always_invoice", payment_behavior: "error_if_incomplete" }
      : { proration_behavior: "create_prorations" }),
  });
  return { itemId: findPackItem(updated)?.id ?? null, previous };
}
