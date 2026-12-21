/**
 * Lumio API — e-mail check for confirmation links without a token (#134)
 *
 * Confirmation links from before the confirmation token have no token. Such
 * a link can still open the order if the visitor types the e-mail address
 * the order was placed with. To keep that from being a guessing oracle:
 *
 *   - the comparison is on normalised values (trimmed, lower case) and in
 *     constant time;
 *   - every attempt is counted in Redis per order number and per gallery,
 *     independent of the client IP, before anything is compared; a check
 *     that matches gives its attempt back. Once a counter is over its cap,
 *     every check for that order number (or that gallery) fails for the
 *     rest of the window, with the same answer as a wrong e-mail.
 */
import { createHash, timingSafeEqual } from "node:crypto";

import { queueRedis } from "../queue.js";

export const ORDER_EMAIL_CHECK_LIMITS = {
  /** Attempts per order number and window (matches are given back). */
  perOrder: 5,
  /** Attempts per gallery and window, across all order numbers. */
  perGallery: 30,
  windowSeconds: 60 * 60,
} as const;

export function normaliseEmail(value: string): string {
  return value.trim().toLowerCase();
}

/** Constant-time comparison of two e-mail addresses after normalising. */
export function emailMatches(given: unknown, stored: string): boolean {
  if (typeof given !== "string") return false;
  const a = normaliseEmail(given);
  if (a.length === 0) return false;
  // Hash first so both buffers have the same length whatever was typed.
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(normaliseEmail(stored)).digest();
  return timingSafeEqual(ha, hb);
}

/** Stand-in for an order number that does not exist, so the same
 *  comparison runs either way. Not a valid address, so nothing matches it
 *  (emailMatches rejects an empty input before comparing). */
export const NO_ORDER_EMAIL = "\u0000no-order";

function keys(galleryId: string, orderNumber: string) {
  const num = orderNumber.trim().toUpperCase();
  return {
    order: `lumio:print:order-email-check:order:${galleryId}:${num}`,
    gallery: `lumio:print:order-email-check:gallery:${galleryId}`,
  };
}

// Counts one attempt on both keys and returns both counts, in one atomic
// step. The window starts with the first attempt (TTL set when INCR
// returns 1). Redis runs a script to completion before the next command,
// so concurrent lookups cannot all slip under the cap.
const COUNT_SCRIPT = `
local o = redis.call('INCR', KEYS[1])
if o == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
local g = redis.call('INCR', KEYS[2])
if g == 1 then redis.call('EXPIRE', KEYS[2], ARGV[1]) end
return {o, g}
`;

// Gives an attempt back after a successful check. Only on keys that still
// exist: a DECR on an expired key would create one without a TTL.
const REFUND_SCRIPT = `
for i, k in ipairs(KEYS) do
  if redis.call('EXISTS', k) == 1 then redis.call('DECR', k) end
end
return 1
`;

/** Counts an attempt for this order number and gallery and says whether
 *  it is within both caps. Throws if Redis is unavailable; the caller must
 *  then refuse. */
export async function countEmailCheckAttempt(
  galleryId: string,
  orderNumber: string
): Promise<boolean> {
  const k = keys(galleryId, orderNumber);
  const [order, gallery] = (await queueRedis().eval(
    COUNT_SCRIPT,
    2,
    k.order,
    k.gallery,
    String(ORDER_EMAIL_CHECK_LIMITS.windowSeconds)
  )) as [number, number];
  return (
    Number(order) <= ORDER_EMAIL_CHECK_LIMITS.perOrder &&
    Number(gallery) <= ORDER_EMAIL_CHECK_LIMITS.perGallery
  );
}

/** A check that matched should not use up the buyer's attempts. */
export async function refundEmailCheckAttempt(
  galleryId: string,
  orderNumber: string
): Promise<void> {
  const k = keys(galleryId, orderNumber);
  await queueRedis().eval(REFUND_SCRIPT, 2, k.order, k.gallery);
}
