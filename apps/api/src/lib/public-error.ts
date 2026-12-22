import Stripe from "stripe";

/**
 * The status the central error handler (server.ts) answers with. Below 500
 * the caller also gets the message. Errors of the Stripe client carry the
 * status of our request to Stripe, and a text that can name keys and
 * accounts: for the caller they are internal errors.
 */
export function errorStatus(err: Error & { statusCode?: number }): number {
  if (err instanceof Stripe.errors.StripeError) return 500;
  return err.statusCode ?? 500;
}

/** `errorResponseBuilder` for a route's rate limit. The central handler uses
 *  the error's name as the code, which is what the frontend translates. */
export function rateLimitError(code: string, message: string) {
  return () => Object.assign(new Error(message), { name: code, statusCode: 429 });
}
