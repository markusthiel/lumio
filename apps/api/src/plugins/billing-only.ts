/**
 * Lumio API — what the owner of a studio suspended by billing may do
 *
 * Billing suspends a studio that has not paid. Its owner can still sign in to
 * choose a plan and pay, and that is all this session is for. The auth plugin
 * asks here for every request, on the matched route pattern and the method,
 * never on the raw URL (the router decodes it, so /%67alleries reaches
 * /galleries). Whatever is not listed is refused, also a route added later.
 *
 * The state is read with every request: once the studio has paid, the same
 * session is a normal one, and it ends when a super admin suspends by hand.
 */

/**
 * The billing page and the frame around it.
 *
 * Not in the list on purpose, although they belong to billing: ending the
 * trial and taking back a cancellation. Neither is a new payment, so neither
 * may be a way out of a suspension.
 */
const BILLING_PAGE = new Set([
  "GET /auth/me",
  "POST /auth/logout",
  "GET /billing/plans",
  "GET /billing/usage",
  "GET /billing/subscription",
  "POST /billing/subscription",
  "POST /billing/portal",
]);

/**
 * Routes that need no session. They run as if nobody was signed in, so the
 * session gives no rights here. Refusing them would only lock this browser
 * out of things every visitor can do: signing in to another studio, a
 * gallery of another studio, unsubscribing from a mail.
 */
const NO_SESSION_NEEDED = new Set([
  "POST /auth/login",
  "POST /auth/login/totp",
  "POST /auth/webauthn/login/start",
  "POST /auth/webauthn/login/finish",
  "POST /auth/checkout-login",
  "POST /auth/impersonate-redeem",
  "GET /auth/setup-password/check",
  "POST /auth/setup-password",
  "POST /auth/forgot-password",
  "GET /auth/reset-password/check",
  "POST /auth/reset-password",
  "GET /auth/confirm-email",
  "GET /auth/tenant-context",
  "GET /instance",
  "GET /meta",
  "GET /announcements/active",
  "GET /broadcasts/unsubscribe",
  "GET /billing/unsubscribe-marketing",
  "POST /csp-report",
]);

/** The same for whole areas: the super admin has a cookie of its own, the
 *  others are for visitors and customers. */
const NO_SESSION_AREAS = /^\/(super|g|p|c|e|u|signup|public)(\/|$)/;

export function billingOnlyRule(
  method: string,
  /** req.routeOptions.url; undefined when no route matched. */
  routeUrl: string | undefined
): "allow" | "anonymous" | "deny" {
  if (!routeUrl?.startsWith("/api/v1/")) return "deny";
  const path = routeUrl.slice("/api/v1".length);
  const route = `${method} ${path}`;
  if (BILLING_PAGE.has(route)) return "allow";
  if (NO_SESSION_NEEDED.has(route) || NO_SESSION_AREAS.test(path)) return "anonymous";
  return "deny";
}
