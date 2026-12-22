/**
 * Lumio API — confirmation token of a print order (#134)
 *
 * The order number (LP-YYYYMMDD-XXXXXXXXXX) is short on purpose — it is read out
 * on the phone — and therefore guessable. The confirmation page needs a
 * secret on top: a random token that the checkout hands to the buyer and
 * that is part of the confirmation URL.
 *
 * Like setup and reset tokens, only the SHA-256 hash is stored; the plain
 * token exists in the checkout response and the buyer's URL only.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export function hashConfirmationToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** 32 random bytes as base64url (43 characters, 256 bits, URL-safe). */
export function newConfirmationToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashConfirmationToken(token) };
}

/** Whether `token` (as it came from the request) belongs to `storedHash`.
 *  Compares the hashes in constant time. Anything that is not a non-empty
 *  string, and an order without a stored hash, never matches. */
export function confirmationTokenMatches(
  token: unknown,
  storedHash: string | null | undefined
): boolean {
  if (typeof token !== "string" || token.length === 0 || token.length > 200) {
    return false;
  }
  if (!storedHash) return false;
  const expected = Buffer.from(storedHash, "utf8");
  const actual = Buffer.from(hashConfirmationToken(token), "utf8");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

/** Stand-in hash for an order number that does not exist, so the same
 *  comparison runs either way. No token hashes to it (it is not hex). */
export const NO_ORDER_TOKEN_HASH = "x".repeat(64);
