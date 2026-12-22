import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * retrySubscriptionCancellations: a studio that waits for its deletion (or
 * was archived) must not be charged. The cancellation at request time can
 * fail, and a checkout opened before the request can still be completed.
 */

const m = vi.hoisted(() => ({
  findMany: vi.fn(),
  findFirst: vi.fn(),
  updateMany: vi.fn(),
  cancel: vi.fn(),
  refund: vi.fn(),
  config: { STRIPE_SECRET_KEY: "test" as string | undefined, PUBLIC_URL: "" },
}));
vi.mock("../db.js", () => ({
  prisma: { tenant: { findMany: m.findMany, findFirst: m.findFirst, updateMany: m.updateMany } },
}));
vi.mock("../config.js", () => ({ config: m.config }));
vi.mock("./stripe-service.js", () => ({ cancelSubscriptionImmediately: m.cancel }));
vi.mock("./early-deletion-refund.js", () => ({ refundEarlyDeletion: m.refund }));
vi.mock("./billing-archive.js", () => ({ restartReadOnlyPhase: vi.fn() }));
vi.mock("./storage-cleanup.js", () => ({}));
vi.mock("./audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("./mail.js", () => ({}));
vi.mock("./mail-i18n.js", () => ({ normalizeLocale: () => "en" }));
vi.mock("../logger.js", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {} },
}));

import { retrySubscriptionCancellations } from "./tenant-deletion.js";

beforeEach(() => {
  m.config.STRIPE_SECRET_KEY = "test";
  m.findMany.mockReset().mockResolvedValue([
    { id: "t1", status: "pending_deletion" },
    { id: "t2", status: "archived" },
  ]);
  m.findFirst.mockReset().mockResolvedValue({ id: "x" });
  m.updateMany.mockReset().mockResolvedValue({ count: 0 });
  m.cancel.mockReset().mockResolvedValue({ canceled: true, reason: "ok" });
});

describe("retrySubscriptionCancellations", () => {
  it("goes on with the next studio when one fails", async () => {
    m.cancel.mockRejectedValueOnce(new Error("Stripe is down"));
    await retrySubscriptionCancellations();
    expect(m.cancel.mock.calls.map((c) => c[0])).toEqual(["t1", "t2"]);
  });

  it("covers pending deletions, archived studios after a failure, and open refunds", async () => {
    await retrySubscriptionCancellations();
    expect(m.findMany.mock.calls[0][0].where.OR).toEqual([
      { status: "pending_deletion" },
      { status: "archived", stripeCancelFailedAt: { not: null } },
      { deletionRefundState: "pending" },
    ]);
  });

  it("leaves a studio alone that was taken back in the meantime", async () => {
    m.findFirst.mockResolvedValueOnce(null);
    await retrySubscriptionCancellations();
    expect(m.findFirst.mock.calls[0][0].where).toEqual({ id: "t1", status: "pending_deletion" });
    expect(m.cancel.mock.calls.map((c) => c[0])).toEqual(["t2"]);
  });

  it("clears an old error of a studio that stays and pays", async () => {
    await retrySubscriptionCancellations();
    expect(m.updateMany).toHaveBeenCalledWith({
      where: {
        status: "active",
        stripeCancelFailedAt: { not: null },
        OR: [{ deletionRefundState: null }, { deletionRefundState: { not: "pending" } }],
        subscription: {
          is: { readOnlySince: null, status: { in: ["active", "trialing"] } },
        },
      },
      data: { stripeCancelFailedAt: null, stripeCancelError: null },
    });
  });

  it("does nothing without Stripe", async () => {
    m.config.STRIPE_SECRET_KEY = undefined;
    await retrySubscriptionCancellations();
    expect(m.findMany).not.toHaveBeenCalled();
  });
});
