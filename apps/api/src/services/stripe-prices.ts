/**
 * Lumio API — prices in Stripe, used by scripts/stripe-bootstrap.ts.
 *
 * Amount and tax behaviour of a Stripe price never change, so a different
 * one means a new price. It takes over the lookup key, by which the webhook
 * handler recognises plans; running subscriptions stay on the old price until
 * moveSubscriptions() has moved them.
 */
import type Stripe from "stripe";

export type TaxBehavior = "inclusive" | "exclusive";

export interface PriceSpec {
  productId: string;
  lookupKey: string;
  unitAmount: number;
  interval: "month" | "year";
  taxBehavior: TaxBehavior;
}

/** The price subscriptions of this product and interval belong on. */
export interface CurrentPrice {
  id: string;
  productId: string;
  interval: "month" | "year";
  unitAmount: number;
}

interface Options {
  /** Only say what would happen. */
  dryRun?: boolean;
  log?: (line: string) => void;
}

/** Without a stated behaviour a price counts as exclusive, as before. */
function sameTax(price: Stripe.Price, wanted: TaxBehavior): boolean {
  return (price.tax_behavior === "inclusive") === (wanted === "inclusive");
}

export async function ensurePrice(
  stripe: Stripe,
  spec: PriceSpec,
  { dryRun = false, log = console.log }: Options = {}
): Promise<CurrentPrice> {
  const { productId, lookupKey, unitAmount, interval, taxBehavior } = spec;
  const current = (id: string): CurrentPrice => ({ id, productId, interval, unitAmount });
  const found = await stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 1 });
  const existing = found.data[0];
  if (existing && existing.unit_amount === unitAmount && sameTax(existing, taxBehavior)) {
    return current(existing.id);
  }
  const what = `${lookupKey}: ${(unitAmount / 100).toFixed(2)} EUR, tax ${taxBehavior}`;
  if (dryRun) {
    log(`  · would create price ${what}${existing ? `, replacing ${existing.id}` : ""}`);
    return current(`(new ${lookupKey})`);
  }
  const created = await stripe.prices.create({
    product: productId,
    unit_amount: unitAmount,
    currency: "eur",
    recurring: { interval },
    lookup_key: lookupKey,
    transfer_lookup_key: true,
    tax_behavior: taxBehavior,
  });
  log(`  · created price ${created.id} (${what})`);
  if (existing) {
    await stripe.prices.update(existing.id, { active: false });
    log(`  · deactivated price ${existing.id}`);
  }
  return current(created.id);
}

const OVER: Stripe.Subscription.Status[] = ["canceled", "incomplete_expired"];

/**
 * Moves running subscriptions from older prices to the current ones. Nothing
 * is charged or credited, and the billing date and a trial stay: only the
 * next invoice uses the new price. A subscription with another amount (an old
 * price somebody kept) is left alone and reported. Can be repeated.
 */
export async function moveSubscriptions(
  stripe: Stripe,
  prices: CurrentPrice[],
  { dryRun = false, log = console.log }: Options = {}
): Promise<{ moved: number; skipped: number; failed: number }> {
  const result = { moved: 0, skipped: 0, failed: 0 };
  for await (const sub of stripe.subscriptions.list({ status: "all", limit: 100 })) {
    if (OVER.includes(sub.status)) continue;
    const items: Stripe.SubscriptionUpdateParams.Item[] = [];
    for (const item of sub.items.data) {
      const product =
        typeof item.price.product === "string" ? item.price.product : item.price.product.id;
      const target = prices.find(
        (p) =>
          p.productId === product &&
          p.interval === item.price.recurring?.interval &&
          item.price.recurring.interval_count === 1
      );
      if (!target || target.id === item.price.id) continue;
      if (target.unitAmount !== item.price.unit_amount) {
        log(`  ! ${sub.id}: pays ${item.price.unit_amount} cents, not moved`);
        result.skipped++;
        continue;
      }
      items.push({ id: item.id, price: target.id });
    }
    if (items.length === 0) continue;
    if (dryRun) {
      log(`  · would move ${sub.id} (${sub.status})`);
      result.moved++;
      continue;
    }
    try {
      await stripe.subscriptions.update(sub.id, { items, proration_behavior: "none" });
      log(`  · moved ${sub.id} (${sub.status})`);
      result.moved++;
    } catch (err) {
      log(`  ! ${sub.id}: ${err instanceof Error ? err.message : String(err)}`);
      result.failed++;
    }
  }
  return result;
}
