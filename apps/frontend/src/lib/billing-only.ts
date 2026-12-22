/**
 * The owner of a studio that billing suspended can sign in, but only to the
 * billing page, to choose a plan and pay. The API refuses everything else
 * (apps/api/src/plugins/billing-only.ts); this keeps the owner away from
 * pages that could only show an error.
 */
const BILLING_PAGE = "/studio/billing";

/** Error code of the API for everything outside the billing page. */
export const BILLING_SUSPENDED = "billing_suspended";

/** Where to go after signing in. */
export function studioEntry(signIn: { billingOnly?: boolean }): string {
  return signIn.billingOnly ? BILLING_PAGE : "/studio";
}

/** Where the owner of a suspended studio has to go from this page, or null. */
export function billingOnlyRedirect(pathname: string): string | null {
  const inStudio = pathname === "/studio" || pathname.startsWith("/studio/");
  return inStudio && pathname !== BILLING_PAGE ? BILLING_PAGE : null;
}

/**
 * Whether the plan of this subscription is booked, so its card needs no
 * button. Same states in which the API changes the plan of the subscription
 * instead of starting a new checkout. Once it has ended, and for a free plan
 * without Stripe, the same plan can be booked again.
 */
export function isPlanBooked(
  sub: { hasStripeId: boolean; status: string } | null
): boolean {
  return !!sub?.hasStripeId && ["active", "trialing", "past_due"].includes(sub.status);
}

/**
 * Whether the open invoice of this subscription has to be paid before the
 * plan can be changed. The API then answers a chosen plan with the invoice.
 */
export function mustPayFirst(
  sub: { hasStripeId: boolean; status: string } | null
): boolean {
  return !!sub?.hasStripeId && sub.status === "past_due";
}

/**
 * Whether a completed checkout still waits for Stripe to report the payment,
 * and whether that already takes longer than usual. Until then no plan can be
 * booked: it would be a second subscription.
 */
export function checkoutWait(search: string, timedOut: boolean): "waiting" | "slow" | null {
  if (new URLSearchParams(search).get("checkout") !== "success") return null;
  return timedOut ? "slow" : "waiting";
}
