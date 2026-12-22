import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Check-then-delete races of the automatic tenant deletions.
 *
 * executeHardDeletion and purgeArchivedTenant read the tenant, check its
 * state and only delete it after some awaits (queueing the storage cleanup
 * can take up to 5 s). A cancel (self-deletion) or a reactivation (billing
 * archive) in that window must win: the decisive delete is conditional on
 * the checked state, so the database decides atomically. A run that loses
 * reports "skipped", writes no "executed" audit entry and sends no mail.
 *
 * Prisma is replaced by a small in-memory store whose deleteMany/updateMany
 * evaluate their where clause against the current row, like Postgres does
 * for a single-row DELETE/UPDATE.
 */

const TENANT = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";

type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({
  tenant: null as Record<string, unknown> | null,
  sub: null as Record<string, unknown> | null,
  calls: [] as string[],
  /** Runs once, right after the next tenant.findUnique (simulates a
   *  concurrent request between a read and the following write). */
  afterFind: null as null | (() => void),
}));

const m = vi.hoisted(() => ({
  enqueueTenant: vi.fn(),
  sendMail: vi.fn(),
  logEvent: vi.fn(),
  cancelStripe: vi.fn(),
}));

/** Minimal where evaluator: equality, { not: null }, { lte }, relation { is }.
 *  Anything else throws so a test cannot pass by ignoring a condition. */
function matches(row: Row | null, where: Row): boolean {
  if (!row) return false;
  for (const [key, cond] of Object.entries(where)) {
    if (key === "AND" || key === "OR") {
      const parts = (cond as Row[]).map((c) => matches(row, c));
      if (!(key === "AND" ? parts.every(Boolean) : parts.some(Boolean))) return false;
      continue;
    }
    if (key === "subscription") {
      const c = cond as { is?: Row };
      if (!c.is || Object.keys(c).length !== 1) throw new Error("unsupported relation filter");
      if (!matches(db.sub, c.is)) return false;
      continue;
    }
    const v = row[key];
    if (cond === null || typeof cond !== "object" || cond instanceof Date) {
      if (v instanceof Date && cond instanceof Date) {
        if (v.getTime() !== cond.getTime()) return false;
      } else if (v !== cond) return false;
      continue;
    }
    for (const [op, arg] of Object.entries(cond as Row)) {
      if (op === "not" && arg === null) {
        if (v === null || v === undefined) return false;
      } else if (op === "not" && typeof arg === "string") {
        if (v === null || v === undefined || v === arg) return false; // NULL as in SQL
      } else if (op === "lte" && arg instanceof Date) {
        if (!(v instanceof Date) || v.getTime() > arg.getTime()) return false;
      } else if (op === "gte" && arg && typeof arg === "object" && "__field" in (arg as Row)) {
        // Field reference (prisma.<model>.fields.<name>): compare with the
        // other column of the same row; NULL never matches, as in SQL.
        const other = row[(arg as { __field: string }).__field];
        if (!(v instanceof Date) || !(other instanceof Date) || v.getTime() < other.getTime()) return false;
      } else {
        throw new Error(`unsupported operator ${op}`);
      }
    }
  }
  return true;
}

vi.mock("../db.js", () => {
  const tenant = {
    findUnique: async () => {
      const row = db.tenant
        ? {
            ...db.tenant,
            users: [{ email: "owner@example.test", name: "O", locale: "en" }],
            subscription: db.sub ? { ...db.sub } : null,
          }
        : null;
      const hook = db.afterFind;
      db.afterFind = null;
      hook?.();
      return row;
    },
    findFirst: async ({ where }: { where: Row }) =>
      matches(db.tenant, where) ? { ...db.tenant } : null,
    // Unconditional, like Prisma: throws when the row is gone.
    delete: async () => {
      if (!db.tenant) throw new Error("P2025 record to delete does not exist");
      db.calls.push("delete");
      db.tenant = null;
      db.sub = null;
      return {};
    },
    update: async ({ data }: { data: Row }) => {
      if (!db.tenant) throw new Error("P2025 record to update not found");
      Object.assign(db.tenant, data);
      return { ...db.tenant };
    },
    deleteMany: async ({ where }: { where: Row }) => {
      if (!matches(db.tenant, where)) return { count: 0 };
      db.calls.push("delete");
      db.tenant = null;
      db.sub = null;
      return { count: 1 };
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      if (!matches(db.tenant, where)) return { count: 0 };
      Object.assign(db.tenant!, data);
      return { count: 1 };
    },
  };
  let running: Promise<unknown> = Promise.resolve();
  const prisma: Record<string, unknown> = {
      tenant,
      billingSubscription: {
        fields: {
          readOnlySince: { __field: "readOnlySince" },
          archivedSince: { __field: "archivedSince" },
        },
        findUnique: async () => (db.sub ? { ...db.sub } : null),
        updateMany: async ({ where, data }: { where: Row; data: Row }) => {
          const { tenantId, ...rest } = where;
          if (tenantId !== TENANT || !matches(db.sub, rest)) return { count: 0 };
          Object.assign(db.sub!, data);
          return { count: 1 };
        },
      },
      user: { findMany: async () => [] },
      $queryRaw: async () => {
        db.calls.push("lock");
        return [];
      },
      // Interactive transactions run one after the other, as they do behind
      // the lock on the subscription row.
      $transaction: async (ops: Promise<unknown>[] | ((tx: unknown) => Promise<unknown>)) => {
        if (typeof ops === "function") {
          const result = running.then(() => ops(prisma));
          running = result.catch(() => {});
          return result;
        }
        const out: unknown[] = [];
        for (const op of ops) out.push(await op);
        return out;
      },
  };
  return { prisma };
});
vi.mock("./queue.js", () => ({
  Queues: { CLEANUP: "lumio:jobs:cleanup" },
  enqueue: (_queue: string, job: { type: string; tenantId: string }) =>
    job.type === "cleanup_tenant" ? m.enqueueTenant(job.tenantId) : Promise.resolve("x"),
}));
vi.mock("./storage.js", () => ({ deleteObject: vi.fn() }));
vi.mock("./audit.js", () => ({ logEvent: m.logEvent }));
vi.mock("./stripe-service.js", () => ({ cancelSubscriptionImmediately: m.cancelStripe }));
vi.mock("./mail.js", () => ({
  sendMail: m.sendMail,
  tmplDeletionRequested: () => ({ subject: "s", html: "h", text: "t" }),
  tmplDeletionCancelled: () => ({ subject: "s", html: "h", text: "t" }),
  tmplDeletionExecuted: () => ({ subject: "executed", html: "h", text: "t" }),
}));
vi.mock("./mail-i18n.js", () => ({ normalizeLocale: () => "en" }));
vi.mock("../logger.js", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}));
vi.mock("../config.js", () => ({ config: { PUBLIC_URL: "http://localhost" } }));

import {
  cancelDeletion,
  executeHardDeletion,
  purgeArchivedTenant,
  requestDeletion,
} from "./tenant-deletion.js";

const PAST = () => new Date(Date.now() - 60_000);

function auditActions(): string[] {
  return m.logEvent.mock.calls.map((c) => (c[0] as { action: string }).action);
}

beforeEach(() => {
  db.calls.length = 0;
  db.afterFind = null;
  m.enqueueTenant.mockReset().mockResolvedValue(undefined);
  m.sendMail.mockReset().mockResolvedValue(undefined);
  m.logEvent.mockReset().mockResolvedValue(undefined);
  m.cancelStripe.mockReset().mockResolvedValue({ canceled: true, reason: "ok" });
});

describe("executeHardDeletion vs. cancelDeletion", () => {
  beforeEach(() => {
    db.tenant = {
      id: TENANT,
      name: "Studio",
      status: "pending_deletion",
      selfDeletionScheduledFor: PAST(),
      stripeCustomerId: null,
      refundedSubscriptionIds: [],
      deletionRefundState: null,
    };
    db.sub = null;
  });

  it("keeps the studio when the owner cancels while the run queues the cleanup", async () => {
    m.enqueueTenant.mockImplementationOnce(async () => {
      const r = await cancelDeletion({ tenantId: TENANT, cancelledById: "u1" });
      expect(r.status).toBe("reactivated");
    });

    const r = await executeHardDeletion(TENANT);

    expect(r.status).toBe("skipped");
    expect(db.tenant).not.toBeNull();
    expect(db.tenant!.status).toBe("active");
    expect(db.calls).not.toContain("delete");
    expect(auditActions()).not.toContain("tenant.self_deletion_executed");
    expect(m.sendMail).not.toHaveBeenCalled();
    // The studio is kept, so a subscription still running is not touched.
    expect(m.cancelStripe).not.toHaveBeenCalled();
    // No second (post-cascade) cleanup job for a studio that still exists.
    expect(m.enqueueTenant).toHaveBeenCalledTimes(1);
  });

  it("keeps the studio when it was cancelled and requested again in between", async () => {
    m.enqueueTenant.mockImplementationOnce(async () => {
      // New request: pending again, but the grace period starts over.
      Object.assign(db.tenant!, {
        status: "pending_deletion",
        selfDeletionScheduledFor: new Date(Date.now() + 60 * 86_400_000),
      });
    });
    const r = await executeHardDeletion(TENANT);
    expect(r.status).toBe("skipped");
    expect(db.tenant).not.toBeNull();
    expect(m.sendMail).not.toHaveBeenCalled();
  });

  it("still deletes, audits and mails when nothing changed", async () => {
    const r = await executeHardDeletion(TENANT);
    expect(r.status).toBe("deleted");
    expect(db.tenant).toBeNull();
    expect(auditActions()).toContain("tenant.self_deletion_executed");
    expect(m.sendMail).toHaveBeenCalledTimes(1);
  });

  it("deletes nothing while the subscription cannot be cancelled, and succeeds later", async () => {
    m.cancelStripe.mockRejectedValueOnce(new Error("Stripe is down"));
    await expect(executeHardDeletion(TENANT)).rejects.toThrow("Stripe is down");
    expect(db.tenant).not.toBeNull();
    expect(m.sendMail).not.toHaveBeenCalled();
    expect(auditActions()).toEqual([]);

    expect((await executeHardDeletion(TENANT)).status).toBe("deleted");
  });

  it("deletes once when two sweeper runs execute the same deletion concurrently", async () => {
    const results = await Promise.all([
      executeHardDeletion(TENANT),
      executeHardDeletion(TENANT),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["deleted", "skipped"]);
    expect(auditActions().filter((a) => a === "tenant.self_deletion_executed")).toHaveLength(1);
    expect(m.sendMail).toHaveBeenCalledTimes(1);
  });

  it("reports not_pending when the run deleted the studio between the cancel's read and write", async () => {
    db.afterFind = () => {
      db.tenant = null; // the sweeper's delete committed in between
    };
    const r = await cancelDeletion({ tenantId: TENANT, cancelledById: "u1" });
    expect(r.status).toBe("not_pending");
    expect(auditActions()).not.toContain("tenant.self_deletion_cancelled");
  });

  it("reports not_pending when the status changed between the cancel's read and write", async () => {
    db.afterFind = () => {
      db.tenant!.status = "active"; // a parallel cancel won
    };
    const r = await cancelDeletion({ tenantId: TENANT, cancelledById: "u1" });
    expect(r.status).toBe("not_pending");
    expect(auditActions()).toEqual([]);
  });

  it("reactivates when the studio is still pending", async () => {
    const r = await cancelDeletion({ tenantId: TENANT, cancelledById: "u1" });
    expect(r.status).toBe("reactivated");
    expect(db.tenant!.status).toBe("active");
    expect(db.tenant!.selfDeletionScheduledFor).toBeNull();
    expect(auditActions()).toEqual(["tenant.self_deletion_cancelled"]);
  });

  it("gives a read-only studio only the time back that it was pending", async () => {
    const day = 86_400_000;
    const now = Date.now();
    db.tenant!.selfDeletionRequestedAt = new Date(now - 5 * day);
    db.sub = {
      readOnlySince: new Date(now - 15 * day),
      archivedSince: null,
      purgeScheduledFor: null,
      reclaimGraceAt: null,
    };
    const r = await cancelDeletion({ tenantId: TENANT, cancelledById: "u1" });
    expect(r.status).toBe("reactivated");
    // The subscription row is locked first, like in the billing run.
    expect(db.calls[0]).toBe("lock");
    const left = now - (db.sub.readOnlySince as Date).getTime();
    expect(Math.abs(left - 10 * day)).toBeLessThan(5_000);
  });

  it("does not move the dates twice when two cancels run in parallel", async () => {
    const day = 86_400_000;
    const now = Date.now();
    db.tenant!.selfDeletionRequestedAt = new Date(now - 5 * day);
    db.sub = {
      readOnlySince: new Date(now - 15 * day),
      archivedSince: null,
      purgeScheduledFor: null,
      reclaimGraceAt: null,
    };
    const cancel = () => cancelDeletion({ tenantId: TENANT, cancelledById: "u1" });
    const results = await Promise.all([cancel(), cancel()]);
    expect(results.map((r) => r.status).sort()).toEqual(["not_pending", "reactivated"]);
    const left = now - (db.sub.readOnlySince as Date).getTime();
    expect(Math.abs(left - 10 * day)).toBeLessThan(5_000);
  });
});

describe("purgeArchivedTenant vs. reactivation", () => {
  beforeEach(() => {
    db.tenant = {
      id: TENANT,
      name: "Studio",
      status: "active",
      stripeCustomerId: null,
      refundedSubscriptionIds: [],
      deletionRefundState: null,
    };
    db.sub = {
      readOnlySince: new Date(Date.now() - 400 * 86_400_000),
      archivedSince: new Date(Date.now() - 300 * 86_400_000),
      purgeScheduledFor: PAST(),
    };
  });

  /** What a new subscription does (Stripe sync or super-admin plan
   *  assignment); older versions left the archive flags set. */
  function reactivate(opts: { clearArchiveFlags: boolean }) {
    db.sub!.readOnlySince = null;
    if (opts.clearArchiveFlags) {
      db.sub!.archivedSince = null;
      db.sub!.purgeScheduledFor = null;
    }
  }

  it("keeps the studio when it is reactivated while the run queues the cleanup", async () => {
    m.enqueueTenant.mockImplementationOnce(async () => reactivate({ clearArchiveFlags: true }));
    const r = await purgeArchivedTenant(TENANT);
    expect(r.status).toBe("skipped");
    expect(db.tenant).not.toBeNull();
    expect(auditActions()).not.toContain("tenant.billing_purge_executed");
    expect(m.sendMail).not.toHaveBeenCalled();
    expect(m.enqueueTenant).toHaveBeenCalledTimes(1);
  });

  it("keeps the studio when the subscription is active again but the archive flags were not cleared yet", async () => {
    m.enqueueTenant.mockImplementationOnce(async () => reactivate({ clearArchiveFlags: false }));
    const r = await purgeArchivedTenant(TENANT);
    expect(r.status).toBe("skipped");
    expect(db.tenant).not.toBeNull();
    expect(m.sendMail).not.toHaveBeenCalled();
  });

  it("keeps the studio when a super admin archives or suspends it in between", async () => {
    m.enqueueTenant.mockImplementationOnce(async () => {
      db.tenant!.status = "suspended";
    });
    const r = await purgeArchivedTenant(TENANT);
    expect(r.status).toBe("skipped");
    expect(db.tenant).not.toBeNull();
  });

  it("does not purge a studio whose archive belongs to an earlier read-only phase", async () => {
    // Reactivated through Stripe by an older version (which cleared
    // readOnlySince but not the archive flags), then the subscription lapsed again: the old
    // archive date and purge date must not delete it right away.
    db.sub!.readOnlySince = new Date(Date.now() - 10 * 86_400_000);
    const r = await purgeArchivedTenant(TENANT);
    expect(r.status).toBe("skipped");
    expect(m.enqueueTenant).not.toHaveBeenCalled();
    expect(db.tenant).not.toBeNull();
  });

  it("keeps the studio when a new read-only phase starts while the run queues the cleanup", async () => {
    m.enqueueTenant.mockImplementationOnce(async () => {
      db.sub!.readOnlySince = new Date();
    });
    const r = await purgeArchivedTenant(TENANT);
    expect(r.status).toBe("skipped");
    expect(db.tenant).not.toBeNull();
    expect(m.sendMail).not.toHaveBeenCalled();
  });

  it("does not even queue the cleanup for a studio that is no longer due", async () => {
    reactivate({ clearArchiveFlags: false });
    const r = await purgeArchivedTenant(TENANT);
    expect(r.status).toBe("skipped");
    expect(m.enqueueTenant).not.toHaveBeenCalled();
    expect(db.tenant).not.toBeNull();
  });

  it("keeps the studio when Stripe still has a paying subscription for it", async () => {
    m.cancelStripe.mockRejectedValueOnce(new Error("sub_1 is active"));
    await expect(purgeArchivedTenant(TENANT)).rejects.toThrow("sub_1 is active");
    expect(m.cancelStripe).toHaveBeenCalledWith(TENANT, { refuseIfPaying: true });
    expect(db.tenant).not.toBeNull();
    expect(m.sendMail).not.toHaveBeenCalled();
  });

  it("still deletes, audits and mails when nothing changed, locking the subscription row first", async () => {
    const r = await purgeArchivedTenant(TENANT);
    expect(r.status).toBe("deleted");
    expect(db.tenant).toBeNull();
    // The subscription row is locked (SELECT … FOR UPDATE) before the
    // delete, so a reactivation that is still writing is waited for.
    expect(db.calls).toEqual(["lock", "delete"]);
    expect(auditActions()).toContain("tenant.billing_purge_executed");
    expect(m.sendMail).toHaveBeenCalledTimes(1);
  });
});

describe("requestDeletion", () => {
  const request = () => requestDeletion({ tenantId: TENANT, requestedById: "u1" });

  // Cancelling a deletion sets the studio to active, so a suspended studio
  // must never get into the deletion.
  it("does not touch a studio that was suspended meanwhile", async () => {
    db.tenant = { id: TENANT, name: "S", status: "active" };
    db.afterFind = () => (db.tenant!.status = "suspended");
    await expect(request()).rejects.toThrow("not active");
    expect(db.tenant).toMatchObject({ status: "suspended" });
    expect(m.cancelStripe).not.toHaveBeenCalled();
  });

  it("schedules the deletion of an active studio", async () => {
    db.tenant = { id: TENANT, name: "S", status: "active" };
    expect((await request()).status).toBe("scheduled");
    expect(db.tenant).toMatchObject({ status: "pending_deletion" });
  });
});
