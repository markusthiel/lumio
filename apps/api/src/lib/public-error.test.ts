import Stripe from "stripe";
import { describe, expect, it } from "vitest";

import { errorStatus, rateLimitError } from "./public-error.js";

describe("errorStatus", () => {
  it("keeps the status of our own and Fastify's errors", () => {
    expect(errorStatus(Object.assign(new Error("x"), { statusCode: 413 }))).toBe(413);
    expect(errorStatus(new Error("x"))).toBe(500);
  });

  // Stripe's text names keys and account ids, and its status is about our
  // request to Stripe, not about the caller's request to us.
  it.each([
    new Stripe.errors.StripePermissionError({ type: "api_error", statusCode: 403, message: "key sk_x" } as never),
    new Stripe.errors.StripeInvalidRequestError({ type: "invalid_request_error", statusCode: 404 } as never),
    new Stripe.errors.StripeRateLimitError({ type: "rate_limit_error", statusCode: 429 } as never),
  ])("treats an error of Stripe as an internal one (%s)", (err) => {
    expect(err.statusCode).toBeLessThan(500);
    expect(errorStatus(err)).toBe(500);
  });
});

it("rateLimitError carries its code to the central error handler", () => {
  const err = rateLimitError("too_many_requests", "m")();
  expect(err).toMatchObject({ name: "too_many_requests", message: "m", statusCode: 429 });
});
