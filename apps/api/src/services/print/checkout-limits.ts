/**
 * Lumio API — limits of the print shop checkout
 *
 * An order makes Lumio send a mail to the address the visitor typed in, with
 * the name the visitor typed in. Without a limit, anybody who can open a
 * gallery could use the studio's sender to mail strangers in bulk.
 *
 * The route is limited per client address. On top of that the mails are
 * counted in Redis, per gallery and per buyer, across addresses and API
 * nodes. Over a cap the order is still taken, only without that mail:
 * refusing it would let one visitor close a shop, or shut out one buyer.
 * Orders that mail nobody before the payment are not counted, nor are
 * checkouts that place no order (wrong tax code, sold-out format).
 */
import { createHash } from "node:crypto";

import { withTimeout } from "../../lib/with-timeout.js";
import { logger } from "../../logger.js";
import { queueRedis } from "../queue.js";
import { normaliseEmail } from "./order-email-check.js";

export const CHECKOUT_LIMITS = {
  /** Checkouts per client address in 10 minutes. The guests of a wedding
   *  share the address of the venue's Wi-Fi, so this is well above what one
   *  person needs. */
  perIp: 60,
  perIpWindow: "10 minutes",
  /** Order mails per gallery and hour. Even a large wedding or a school stays
   *  below this right after the link went out. */
  perGalleryHour: 100,
  /** Order mails per gallery and day. Bounds what a patient sender gets out of
   *  one gallery link. */
  perGalleryDay: 300,
  /** Order mails per buyer's address and day, across all galleries. Room for
   *  several orders, useless for flooding somebody's inbox. */
  perRecipientDay: 10,
} as const;

const HOUR_S = 60 * 60;
const DAY_S = 24 * HOUR_S;

/** How long a checkout waits for Redis before it goes on without. */
const REDIS_TIMEOUT_MS = 2_000;

/** The counted keys, each with its cap and window. The address is hashed (no
 *  personal data in Redis), and "name+tag@" counts as "name@", because both
 *  reach the same inbox. */
function counters(galleryId: string, email: string) {
  const [local, domain] = normaliseEmail(email).split("@");
  const inbox = createHash("sha256")
    .update(`${local.split("+")[0]}@${domain}`)
    .digest("hex");
  const prefix = "lumio:print:checkout";
  return [
    [`${prefix}:gallery-hour:${galleryId}`, CHECKOUT_LIMITS.perGalleryHour, HOUR_S],
    [`${prefix}:gallery-day:${galleryId}`, CHECKOUT_LIMITS.perGalleryDay, DAY_S],
    [`${prefix}:recipient-day:${inbox}`, CHECKOUT_LIMITS.perRecipientDay, DAY_S],
  ] as const;
}

// Counts on every key, or on none when one of them is at its cap. A script
// runs to completion in Redis, so concurrent checkouts cannot slip past.
// ARGV: the caps, then the windows.
const RESERVE_SCRIPT = `
for i, k in ipairs(KEYS) do
  if tonumber(redis.call('GET', k) or '0') >= tonumber(ARGV[i]) then return 0 end
end
for i, k in ipairs(KEYS) do
  if redis.call('INCR', k) == 1 then redis.call('EXPIRE', k, ARGV[#KEYS + i]) end
end
return 1
`;

// Only on keys that still exist: a DECR on an expired key would create one
// without a TTL.
const RELEASE_SCRIPT = `
for i, k in ipairs(KEYS) do
  if redis.call('EXISTS', k) == 1 then redis.call('DECR', k) end
end
return 1
`;

/**
 * Counts the mail to the buyer of an order in this gallery. False = over a
 * cap, send none. Without Redis the answer is true: the limit per client
 * address still holds.
 */
export async function reserveCheckout(
  galleryId: string,
  email: string
): Promise<boolean> {
  const c = counters(galleryId, email);
  try {
    const reserved = await withTimeout(
      queueRedis().eval(
        RESERVE_SCRIPT,
        c.length,
        ...c.map(([key]) => key),
        ...c.map(([, cap]) => String(cap)),
        ...c.map(([, , window]) => String(window))
      ),
      REDIS_TIMEOUT_MS
    );
    return Number(reserved) === 1;
  } catch (err) {
    logger.warn({ err, galleryId }, "print.checkout_limit.redis_failed");
    return true;
  }
}

/** Takes the count back when no order came of it. */
export async function releaseCheckout(
  galleryId: string,
  email: string
): Promise<void> {
  const c = counters(galleryId, email);
  try {
    await withTimeout(
      queueRedis().eval(RELEASE_SCRIPT, c.length, ...c.map(([key]) => key)),
      REDIS_TIMEOUT_MS
    );
  } catch (err) {
    logger.warn({ err, galleryId }, "print.checkout_limit.redis_failed");
  }
}
