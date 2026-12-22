import { beforeEach, describe, expect, it, vi } from "vitest";

/** Who may mail people outside the studio. Print shops use this too, so it
 *  must never stand in the way of an installation without billing. */

const isStripeEnabled = vi.hoisted(() => vi.fn());
const findUnique = vi.hoisted(() => vi.fn());
vi.mock("./stripe-client.js", () => ({ isStripeEnabled }));
vi.mock("../db.js", () => ({ prisma: { billingSubscription: { findUnique } } }));

import { canSendExternalMail } from "./outbound-mail-gate.js";

const sub = (over: object) => ({
  status: "trialing",
  stripeSubscriptionId: null,
  comped: false,
  ...over,
});

beforeEach(() => {
  isStripeEnabled.mockReset().mockReturnValue(true);
  findUnique.mockReset();
});

describe("canSendExternalMail", () => {
  it("is always true without billing, whatever the database says", async () => {
    isStripeEnabled.mockReturnValue(false);
    findUnique.mockResolvedValue(sub({}));
    expect(await canSendExternalMail("t1")).toBe(true);
  });

  it.each([
    ["trial without a card", sub({}), false],
    ["trial with a card", sub({ stripeSubscriptionId: "sub_1" }), true],
    ["free of charge", sub({ comped: true }), true],
    ["set up by a super admin", null, true],
  ])("%s", async (_name, row, allowed) => {
    findUnique.mockResolvedValue(row);
    expect(await canSendExternalMail("t1")).toBe(allowed);
  });
});
