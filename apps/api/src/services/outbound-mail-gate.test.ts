import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * canSendExternalMail(): Mails an fremde Adressen erst nach abgeschlossenem
 * Stripe-Checkout — gesperrt ist nur die kartenlose Self-Service-Trial.
 */
const stripeEnabled = vi.hoisted(() => ({ value: true }));
const findUnique = vi.hoisted(() => vi.fn());

vi.mock("./stripe-client.js", () => ({
  isStripeEnabled: () => stripeEnabled.value,
}));
vi.mock("../db.js", () => ({
  prisma: { billingSubscription: { findUnique } },
}));

const { canSendExternalMail } = await import("./outbound-mail-gate.js");

const sub = (over: Record<string, unknown>) => ({
  status: "trialing",
  stripeSubscriptionId: null,
  comped: false,
  ...over,
});

describe("canSendExternalMail", () => {
  beforeEach(() => {
    stripeEnabled.value = true;
    findUnique.mockReset();
  });

  it("blocks a cardless self-service trial", async () => {
    findUnique.mockResolvedValue(sub({}));
    expect(await canSendExternalMail("t1")).toBe(false);
  });

  it("allows a trial once checkout is done (card on file)", async () => {
    findUnique.mockResolvedValue(sub({ stripeSubscriptionId: "sub_123" }));
    expect(await canSendExternalMail("t1")).toBe(true);
  });

  it("allows comped tenants", async () => {
    findUnique.mockResolvedValue(sub({ status: "active", comped: true }));
    expect(await canSendExternalMail("t1")).toBe(true);
  });

  it("allows tenants without a subscription row", async () => {
    findUnique.mockResolvedValue(null);
    expect(await canSendExternalMail("t1")).toBe(true);
  });

  it("always allows when billing is off (self-host)", async () => {
    stripeEnabled.value = false;
    findUnique.mockResolvedValue(sub({}));
    expect(await canSendExternalMail("t1")).toBe(true);
    expect(findUnique).not.toHaveBeenCalled();
  });
});
