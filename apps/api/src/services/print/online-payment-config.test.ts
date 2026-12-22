import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Online payment may only be offered when it can be completed: the browser
 * needs the publishable key, and without the Connect webhook secret nobody
 * would ever learn that the customer has paid.
 */
const config = vi.hoisted(() => ({}) as Record<string, string | undefined>);
const connectRow = vi.hoisted(() => ({
  stripeConnectedAccountId: "acct_1",
  chargesEnabled: true,
  payoutsEnabled: true,
  detailsSubmitted: true,
  onboardedAt: null,
}));
vi.mock("../../config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../config.js")>();
  return { config: Object.assign(config, real.config) };
});
vi.mock("../../db.js", () => ({
  prisma: { tenantStripeConnect: { findUnique: vi.fn().mockResolvedValue(connectRow) } },
}));

import { isOnlinePrintPaymentConfigured } from "../stripe-client.js";
import { getConnectStatus } from "./stripe-connect.js";

const KEYS = ["STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY", "STRIPE_CONNECT_WEBHOOK_SECRET"];

beforeEach(() => {
  for (const k of KEYS) config[k] = "set";
});

describe("isOnlinePrintPaymentConfigured", () => {
  it("is true with all three settings", async () => {
    expect(isOnlinePrintPaymentConfigured()).toBe(true);
    expect(await getConnectStatus("t1")).toMatchObject({ ready: true, platformReady: true });
  });

  it.each(KEYS)("is false without %s, and the studio is told", async (key) => {
    config[key] = "";
    expect(isOnlinePrintPaymentConfigured()).toBe(false);
    expect(await getConnectStatus("t1")).toMatchObject({ ready: false, platformReady: false });
  });
});
