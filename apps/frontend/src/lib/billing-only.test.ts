import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { billingOnlyRedirect, checkoutWait, isPlanBooked, mustPayFirst, studioEntry } from "./billing-only";

describe("studioEntry", () => {
  it("leads the owner of a suspended studio to the billing page", () => {
    expect(studioEntry({ billingOnly: true })).toBe("/studio/billing");
  });
  it("leads everybody else to the studio, also with an older API", () => {
    expect(studioEntry({ billingOnly: false })).toBe("/studio");
    expect(studioEntry({})).toBe("/studio");
  });
});

describe("billingOnlyRedirect", () => {
  it.each(["/studio", "/studio/settings", "/studio/billing-x", "/studio/abc/stats"])(
    "%s leads back to billing", (path) => {
      expect(billingOnlyRedirect(path)).toBe("/studio/billing");
    });
  it.each(["/studio/billing", "/login", "/g/wedding", "/studios"])("stays on %s", (path) => {
    expect(billingOnlyRedirect(path)).toBeNull();
  });
});

describe("isPlanBooked", () => {
  it.each(["canceled", "unpaid", "paused", "incomplete_expired"])(
    "after the subscription is %s, the old plan can be booked again", (status) => {
      expect(isPlanBooked({ hasStripeId: true, status })).toBe(false);
    });
  it.each(["active", "trialing", "past_due"])("the plan of a subscription that is %s is booked", (status) => {
    expect(isPlanBooked({ hasStripeId: true, status })).toBe(true);
  });
  it("a plan without a Stripe subscription can be booked", () => {
    expect(isPlanBooked({ hasStripeId: false, status: "active" })).toBe(false);
    expect(isPlanBooked(null)).toBe(false);
  });
});

describe("mustPayFirst", () => {
  it("only while a payment of the running subscription is missing", () => {
    expect(mustPayFirst({ hasStripeId: true, status: "past_due" })).toBe(true);
    for (const status of ["active", "trialing", "unpaid", "canceled"]) {
      expect(mustPayFirst({ hasStripeId: true, status })).toBe(false);
    }
    expect(mustPayFirst({ hasStripeId: false, status: "past_due" })).toBe(false);
    expect(mustPayFirst(null)).toBe(false);
  });
});

describe("checkoutWait", () => {
  it("waits for Stripe only after a completed checkout", () => {
    expect(checkoutWait("?checkout=success&session_id=cs_1", false)).toBe("waiting");
    expect(checkoutWait("", false)).toBeNull();
    expect(checkoutWait("", true)).toBeNull();
  });
  it("keeps the plans locked when Stripe takes longer, so nobody pays twice", () => {
    expect(checkoutWait("?checkout=success", true)).toBe("slow");
  });
});

describe("a studio suspended while the owner works in it", () => {
  afterEach(() => vi.unstubAllGlobals());

  const answer = async (pathname: string, error: string) => {
    const replace = vi.fn();
    vi.stubGlobal("window", { location: { pathname, replace } });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error }), { status: 403 }));
    await expect(api.me()).rejects.toMatchObject({ status: 403, code: error });
    return replace;
  };

  it("the next refused request leads to billing", async () => {
    expect(await answer("/studio/files", "billing_suspended")).toHaveBeenCalledWith("/studio/billing");
  });
  it("no reload loop on the billing page, nothing on other refusals", async () => {
    expect(await answer("/studio/billing", "billing_suspended")).not.toHaveBeenCalled();
    expect(await answer("/studio/files", "forbidden")).not.toHaveBeenCalled();
  });
});
