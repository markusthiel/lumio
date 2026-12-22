import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The worker cannot send mails, so a payment it records is announced here:
 * the normal one, and one for an order that was no longer waiting for it.
 */
const findMany = vi.hoisted(() => vi.fn());
const findFirst = vi.hoisted(() => vi.fn());
const create = vi.hoisted(() => vi.fn());
const queryRaw = vi.hoisted(() => vi.fn());
const sendOrderMails = vi.hoisted(() => vi.fn());
vi.mock("../db.js", () => ({
  prisma: {
    printOrder: { findMany },
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({ $queryRaw: queryRaw, printOrderEvent: { findFirst, create } }),
  },
}));
vi.mock("./print/orders.js", () => ({ sendOrderMails }));

import { runOnce } from "./print-mail-sweeper.js";

const isLateQuery = (q: { where: Record<string, unknown> }) =>
  q.where.stripeChargeId !== undefined;

beforeEach(() => {
  findMany.mockReset().mockResolvedValue([]);
  findFirst.mockReset().mockResolvedValue(null);
  create.mockReset();
  queryRaw.mockReset();
  sendOrderMails.mockReset().mockResolvedValue(undefined);
});

describe("print mail sweeper", () => {
  it("tells the studio once about a late payment", async () => {
    findMany.mockImplementation(async (q) => (isLateQuery(q) ? [{ id: "o1" }] : []));
    await runOnce();
    expect(create.mock.calls[0][0].data).toMatchObject({
      printOrderId: "o1",
      eventType: "mails_sent_late_payment",
    });
    expect(sendOrderMails.mock.calls).toEqual([["o1", "late_payment"]]);
  });

  it("still sends the payment mails", async () => {
    findMany.mockImplementation(async (q) => (isLateQuery(q) ? [] : [{ id: "o2" }]));
    await runOnce();
    expect(sendOrderMails.mock.calls).toEqual([["o2", "paid"]]);
  });

  it("sends nothing when another instance has set the marker", async () => {
    findMany.mockImplementation(async (q) => (isLateQuery(q) ? [{ id: "o1" }] : []));
    findFirst.mockResolvedValue({ id: "e1" });
    await runOnce();
    expect(sendOrderMails).not.toHaveBeenCalled();
  });

  it("finds an online order the studio has already moved on", async () => {
    await runOnce();
    const where = findMany.mock.calls.map(([q]) => q.where).find((w) => w.OR);
    expect(where.OR).toContainEqual({ status: "paid" });
    const later = where.OR.find((w: { paymentMode?: string }) => w.paymentMode);
    expect(later.paymentMode).toBe("stripe_connect");
    expect([...later.status.in].sort()).toEqual([
      "delivered",
      "in_production",
      "ready_for_pickup",
      "shipped",
    ]);
  });

  it("locks the order before it looks for the marker", async () => {
    findMany.mockImplementation(async (q) => (isLateQuery(q) ? [] : [{ id: "o2" }]));
    await runOnce();
    expect(queryRaw.mock.calls[0][0].join("?")).toContain("FOR UPDATE");
    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      findFirst.mock.invocationCallOrder[0]
    );
  });
});
