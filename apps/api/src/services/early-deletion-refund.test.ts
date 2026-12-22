import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Refund at the deletion request, and what happens when the owner takes the
 * studio back. The rule behind all of it: never studio and money.
 *
 * Database and Stripe lookups are in-memory; the conditions of the writes are
 * evaluated, because they decide who wins a race. deletion-refund.test.ts
 * covers which payments are found and how they are refunded.
 */
const TENANT = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";
const DAY = 86_400_000;

type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({
  tenant: null as Record<string, unknown> | null,
  sub: null as Record<string, unknown> | null,
}));
const m = vi.hoisted(() => ({
  sendMail: vi.fn(),
  logEvent: vi.fn(),
  cancelStripe: vi.fn(),
  find: vi.fn(),
  findUnknown: vi.fn(),
  refund: vi.fn(),
  inProgress: vi.fn(),
  events: [] as Record<string, unknown>[],
  refundMail: vi.fn(),
  cancelledMail: vi.fn(),
}));

function matches(row: Row | null, where: Row): boolean {
  if (!row) return false;
  return Object.entries(where).every(([key, cond]) => {
    if (key === "AND") return (cond as Row[]).every((c) => matches(row, c));
    if (key === "OR") return (cond as Row[]).some((c) => matches(row, c));
    if (key === "subscription") return matches(db.sub, (cond as { is: Row }).is);
    if (key === "tenantId") return cond === TENANT;
    const v = row[key] ?? null;
    if (v instanceof Date && cond instanceof Date) return v.getTime() === cond.getTime();
    if (cond === null || typeof cond !== "object" || cond instanceof Date) return v === cond;
    return Object.entries(cond as Row).every(([op, arg]) => {
      if (op === "not" && arg === null) return v !== null;
      if (op === "not") return v !== null && v !== arg;
      if (op === "in") return (arg as unknown[]).includes(v);
      if (op === "lte") return v instanceof Date && v <= (arg as Date);
      if (op === "gt") return v instanceof Date && v > (arg as Date);
      throw new Error(`unsupported operator ${op}`);
    });
  });
}

vi.mock("../db.js", () => {
  const full = () =>
    db.tenant && {
      ...db.tenant,
      users: [{ email: "owner@example.test", name: "O", locale: "en" }],
      subscription: db.sub && { ...db.sub },
    };
  const table = (row: () => Row | null) => ({
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      if (!matches(row(), where)) return { count: 0 };
      Object.assign(row()!, data);
      return { count: 1 };
    },
  });
  let running: Promise<unknown> = Promise.resolve();
  const prisma = {
    tenant: {
      ...table(() => db.tenant),
      findUnique: async () => full(),
      findFirst: async ({ where }: { where: Row }) => (matches(db.tenant, where) ? full() : null),
      findMany: async ({ where }: { where: Row }) => (matches(db.tenant, where) ? [full()] : []),
      deleteMany: async ({ where }: { where: Row }) => {
        if (!matches(db.tenant, where)) return { count: 0 };
        db.tenant = null;
        return { count: 1 };
      },
    },
    billingSubscription: {
      ...table(() => db.sub),
      findUnique: async () => db.sub && { ...db.sub },
    },
    event: {
      findMany: async () => m.events.filter((e) => String(e.action).includes("refund")),
      create: async ({ data }: { data: Row }) => m.events.push(data),
    },
    user: { findMany: async () => [{ email: "owner@example.test", name: "O", locale: "en" }] },
    $queryRaw: async () => [],
    // One after the other, as behind the lock on the subscription row.
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const result = running.then(() => fn(prisma));
      running = result.catch(() => {});
      return result;
    },
  };
  return { prisma };
});
vi.mock("../config.js", () => ({ config: { STRIPE_SECRET_KEY: "test", PUBLIC_URL: "" } }));
vi.mock("../logger.js", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {} },
}));
vi.mock("./storage-cleanup.js", () => ({
  enqueueTenantStorageCleanup: async () => {},
  tenantStoragePrefix: () => "t/",
}));
vi.mock("./audit.js", () => ({ logEvent: m.logEvent }));
vi.mock("./stripe-service.js", () => ({ cancelSubscriptionImmediately: m.cancelStripe }));
vi.mock("./deletion-refund.js", () => ({
  findPaymentsToRefund: m.find,
  findUnknownSubscription: m.findUnknown,
  findPaymentsInProgress: m.inProgress,
  requireKnownSubscriptions: async () => {},
  needsRefund: (p: { amount: number; refusedReason?: string }) => p.amount > 0 && !p.refusedReason,
  refundPayments: m.refund,
}));
vi.mock("./mail.js", () => {
  const mail = { subject: "s", html: "h", text: "t" };
  return {
    sendMail: m.sendMail,
    tmplDeletionRequested: () => mail,
    tmplDeletionExecuted: () => mail,
    tmplDeletionCancelled: (o: unknown) => (m.cancelledMail(o), mail),
    tmplDeletionRefund: (o: unknown) => (m.refundMail(o), mail),
  };
});

import { refundEarlyDeletion } from "./early-deletion-refund.js";
import {
  cancelDeletion,
  executeHardDeletion,
  requestDeletion,
  retrySubscriptionCancellations,
} from "./tenant-deletion.js";

const payment = (sub = "sub_1", over: Row = {}) => ({
  subscriptionId: sub,
  chargeId: `ch_${sub}`,
  amount: 1900,
  currency: "eur",
  refunds: [] as Row[],
  refusedReason: null as string | null,
  ...over,
});
const refundOf = (sub = "sub_1") => ({
  refundId: `re_${sub}`,
  subscriptionId: sub,
  chargeId: `ch_${sub}`,
  amount: 1900,
  currency: "eur",
});
const request = () => requestDeletion({ tenantId: TENANT, requestedById: "u1" });
const takeBack = () => cancelDeletion({ tenantId: TENANT, cancelledById: "u1" });
const audits = (action: string) =>
  m.events.filter((e) => e.action === action) as { payload: Row }[];
const PERIOD_END = new Date(Date.now() + 25 * DAY);

beforeEach(() => {
  vi.clearAllMocks();
  m.events.length = 0;
  db.tenant = {
    id: TENANT,
    name: "Studio",
    status: "active",
    stripeCustomerId: "cus_1",
    deletionRefundState: null,
    deletionRefundRequestedAt: null,
    refundedSubscriptionIds: [],
  };
  db.sub = {
    stripeSubscriptionId: "sub_1",
    status: "active",
    currentPeriodEnd: PERIOD_END,
    readOnlySince: null,
    archivedSince: null,
    purgeScheduledFor: null,
    reclaimGraceAt: null,
  };
  m.sendMail.mockResolvedValue(undefined);
  m.logEvent.mockResolvedValue(undefined);
  m.cancelStripe.mockResolvedValue({ canceled: true, reason: "ok" });
  m.find.mockResolvedValue([payment()]);
  m.findUnknown.mockResolvedValue(null);
  m.inProgress.mockResolvedValue([]);
  m.refund.mockImplementation(async (_t: string, ps: ReturnType<typeof payment>[]) => ({
    refunds: ps.flatMap((p) => [
      ...p.refunds,
      ...(p.amount > 0 && !p.refusedReason ? [refundOf(p.subscriptionId)] : []),
    ]),
    refused: ps.filter((p) => p.refusedReason).map((p) => ({ ...p, reason: p.refusedReason })),
  }));
});

describe("the request", () => {
  it("refunds at once, ends the paid period, audits it and tells the owner", async () => {
    await request();
    const requestedAt = db.tenant!.selfDeletionRequestedAt;
    expect(m.find).toHaveBeenCalledWith({
      tenantId: TENANT, stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_1", requestedAt,
    });
    expect(m.refund).toHaveBeenCalledTimes(1);
    expect(db.tenant).toMatchObject({
      status: "pending_deletion",
      deletionRefundState: "settled",
      deletionRefundRequestedAt: requestedAt,
      refundedSubscriptionIds: ["sub_1"],
    });
    expect(db.sub!.status).toBe("canceled");
    expect(db.sub!.readOnlySince).toBeInstanceOf(Date);
    expect((db.sub!.currentPeriodEnd as Date).getTime()).toBeLessThanOrEqual(Date.now());
    expect(audits("tenant.self_deletion_refunded")).toMatchObject([
      { tenantId: null, targetId: TENANT, payload: refundOf() },
    ]);
    expect(m.refundMail).toHaveBeenCalledWith(expect.objectContaining({ refunds: [refundOf()] }));
  });

  it("changes nothing for a studio without a payment to refund", async () => {
    m.find.mockResolvedValue([]);
    await request();
    expect(m.refund.mock.calls.every(([, ps]) => ps.length === 0)).toBe(true);
    expect(db.tenant!.deletionRefundState).toBe("settled");
    expect(db.sub).toMatchObject({ readOnlySince: null, currentPeriodEnd: PERIOD_END });
    expect(m.refundMail).not.toHaveBeenCalled();
  });

  it("does not refund a subscription that could not be cancelled; the retry does both", async () => {
    m.cancelStripe.mockRejectedValueOnce(new Error("Stripe is down"));
    await request();
    expect(m.refund).not.toHaveBeenCalled();
    await retrySubscriptionCancellations();
    expect(m.refund).toHaveBeenCalledTimes(1);
    expect(db.tenant!.deletionRefundState).toBe("settled");
  });

  it("still accepts the request when the refund fails, and shows the error", async () => {
    m.refund.mockRejectedValueOnce(new Error("Stripe is down"));
    expect((await request()).status).toBe("scheduled");
    expect(db.tenant).toMatchObject({
      deletionRefundState: "pending", stripeCancelError: "Refund: Stripe is down",
    });
    const since = db.tenant!.stripeCancelFailedAt;
    // The cancellation succeeds and clears the error before the next try.
    m.cancelStripe.mockImplementation(async () => {
      Object.assign(db.tenant!, { stripeCancelFailedAt: null, stripeCancelError: null });
      return { canceled: false, reason: "nothing_to_cancel" };
    });
    m.refund.mockRejectedValueOnce(new Error("Still down"));
    await retrySubscriptionCancellations();
    expect(db.tenant).toMatchObject({
      stripeCancelFailedAt: since, stripeCancelError: "Refund: Still down",
    });
    await retrySubscriptionCancellations();
    expect(db.tenant).toMatchObject({ deletionRefundState: "settled", stripeCancelError: null });
    expect(m.refundMail).toHaveBeenCalledTimes(1);
  });

  it("does not touch the period of a stored subscription that was not refunded", async () => {
    m.find.mockResolvedValue([payment("sub_2")]);
    await request();
    expect(db.tenant!.refundedSubscriptionIds).toEqual(["sub_2"]);
    expect(db.sub).toMatchObject({ readOnlySince: null, currentPeriodEnd: PERIOD_END });
  });

  it("keeps the paid period when Stripe refuses for good, and audits it", async () => {
    // Known before, or only when the refund is tried.
    for (const known of [true, false]) {
      m.events.length = 0;
      Object.assign(db.tenant!, { status: "active", deletionRefundState: null });
      m.find.mockResolvedValue([payment("sub_1", known ? { refusedReason: "disputed" } : {})]);
      if (!known) {
        m.refund.mockResolvedValueOnce({
          refunds: [], refused: [{ subscriptionId: "sub_1", reason: "too_old" }],
        });
      }
      await request();
      expect(db.tenant).toMatchObject({ deletionRefundState: "settled", refundedSubscriptionIds: [] });
      expect(db.tenant!.deletionRefundRequestedAt ?? null).toBeNull();
      expect(db.sub).toMatchObject({ readOnlySince: null, currentPeriodEnd: PERIOD_END });
      expect(audits("tenant.self_deletion_refund_refused")).toHaveLength(1);
    }
    expect(m.refundMail).not.toHaveBeenCalled();
  });

  it("audits a subscription that qualifies but is unknown to Stripe", async () => {
    m.find.mockResolvedValue([]);
    m.findUnknown.mockResolvedValue({ subscriptionId: "sub_1", reason: "stripe_not_configured" });
    await request();
    expect(audits("tenant.self_deletion_refund_refused")).toHaveLength(1);
  });
});

describe("taking the studio back", () => {
  it("leaves it read-only after a refund, and says so", async () => {
    await request();
    expect((await takeBack()).status).toBe("reactivated");
    expect(db.tenant!.status).toBe("active");
    expect(db.sub!.readOnlySince).toBeInstanceOf(Date);
    await vi.waitFor(() =>
      expect(m.cancelledMail).toHaveBeenCalledWith(expect.objectContaining({ refunded: true })));
  });

  it("gives the paid period back when nothing was refunded", async () => {
    m.find.mockResolvedValue([]);
    await request();
    await takeBack();
    expect(db.sub).toMatchObject({ readOnlySince: null, currentPeriodEnd: PERIOD_END });
    await vi.waitFor(() =>
      expect(m.cancelledMail).toHaveBeenCalledWith(expect.objectContaining({ refunded: false })));
  });

  it("before the refund starts: keeps the period, no money", async () => {
    m.find.mockImplementationOnce(async () => {
      expect((await takeBack()).status).toBe("reactivated");
      return [payment()];
    });
    await request();
    expect(m.refund).not.toHaveBeenCalled();
    expect(db.sub).toMatchObject({ readOnlySince: null, currentPeriodEnd: PERIOD_END });
  });

  it("while the refund is under way: money, no period", async () => {
    m.refund.mockImplementationOnce(async () => {
      await takeBack();
      expect(db.sub!.readOnlySince).toBeInstanceOf(Date);
      return { refunds: [refundOf()], refused: [] };
    });
    await request();
    expect(db.tenant).toMatchObject({ status: "active", deletionRefundState: "settled" });
    expect(db.sub!.status).toBe("canceled");
  });

  it("with a refund still owed: it is made later, and a new plan is left alone", async () => {
    m.refund.mockRejectedValueOnce(new Error("Stripe is down"));
    await request();
    await takeBack();
    expect(db.sub!.readOnlySince).toBeInstanceOf(Date);
    // Bought a new plan, which Stripe lists as paid after the request.
    db.sub = {
      stripeSubscriptionId: "sub_new", status: "active",
      currentPeriodEnd: PERIOD_END, readOnlySince: null,
    };
    m.find.mockImplementation(async ({ onlySubscriptions: only }: { onlySubscriptions?: string[] }) =>
      [payment(), payment("sub_new")].filter((p) => !only || only.includes(p.subscriptionId)));
    m.cancelStripe.mockClear();
    m.refund.mockClear();
    await retrySubscriptionCancellations();
    expect(m.cancelStripe).not.toHaveBeenCalled();
    expect(m.refund.mock.calls[0][1].map((p: Row) => p.subscriptionId)).toEqual(["sub_1"]);
    expect(db.tenant!.deletionRefundState).toBe("settled");
    expect(db.sub).toMatchObject({ status: "active", readOnlySince: null });
  });
});

describe("once per studio", () => {
  it("does not refund a second purchase after the first was refunded", async () => {
    await request();
    await takeBack();
    db.sub = {
      stripeSubscriptionId: "sub_2", status: "active",
      currentPeriodEnd: PERIOD_END, readOnlySince: null,
    };
    m.find.mockResolvedValue([payment("sub_2")]);
    m.refund.mockClear();
    vi.useFakeTimers({ now: Date.now() + DAY, toFake: ["Date"] });
    await request();
    vi.useRealTimers();
    expect(m.refund).not.toHaveBeenCalled();
    expect(db.sub).toMatchObject({ readOnlySince: null, currentPeriodEnd: PERIOD_END });
  });
});

describe("several runs", () => {
  it("settles once: one audit entry, one mail", async () => {
    Object.assign(db.tenant!, { status: "pending_deletion", selfDeletionRequestedAt: new Date() });
    await Promise.all([refundEarlyDeletion(TENANT), refundEarlyDeletion(TENANT)]);
    expect(audits("tenant.self_deletion_refunded")).toHaveLength(1);
    expect(m.refundMail).toHaveBeenCalledTimes(1);
  });

  it("finishes a run that died after the refund", async () => {
    const at = new Date();
    Object.assign(db.tenant!, {
      status: "pending_deletion", selfDeletionRequestedAt: at, deletionRefundRequestedAt: at,
      deletionRefundState: "pending", refundedSubscriptionIds: ["sub_1"],
    });
    m.find.mockResolvedValue([payment("sub_1", { amount: 0, refunds: [refundOf()] })]);
    await refundEarlyDeletion(TENANT);
    expect(audits("tenant.self_deletion_refunded")).toHaveLength(1);
    expect(db.sub!.readOnlySince).toBeInstanceOf(Date);
  });

  it("does not ask Stripe again once settled, unless something was cancelled since", async () => {
    await request();
    m.find.mockClear();
    m.cancelStripe.mockResolvedValue({ canceled: false, reason: "nothing_to_cancel" });
    await retrySubscriptionCancellations();
    expect(m.find).not.toHaveBeenCalled();
    // A checkout that was still open at the request was completed.
    m.cancelStripe.mockResolvedValue({ canceled: true, reason: "ok" });
    m.find.mockResolvedValue([
      payment("sub_1", { amount: 0, refunds: [refundOf()] }), payment("sub_2"),
    ]);
    await retrySubscriptionCancellations();
    expect(audits("tenant.self_deletion_refunded").map((e) => e.payload.subscriptionId)).toEqual(["sub_1", "sub_2"]);
    expect(db.tenant!.refundedSubscriptionIds).toEqual(["sub_1", "sub_2"]);
  });
});

describe("the final deletion", () => {
  const due = () =>
    Object.assign(db.tenant!, {
      status: "pending_deletion",
      selfDeletionRequestedAt: new Date(Date.now() - 60 * DAY),
      selfDeletionScheduledFor: new Date(Date.now() - 1000),
    });

  it("makes a refund that is still open, also for requests from before the update", async () => {
    due();
    expect((await executeHardDeletion(TENANT)).status).toBe("deleted");
    expect(m.refund).toHaveBeenCalledTimes(1);
  });

  it("keeps the studio while the refund fails", async () => {
    due();
    m.refund.mockRejectedValue(new Error("Stripe is down"));
    await expect(executeHardDeletion(TENANT)).rejects.toThrow("Stripe is down");
    expect(db.tenant).not.toBeNull();
  });
});
