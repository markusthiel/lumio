import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Both automatic tenant deletions (self-service after the grace period,
 * GDPR Art. 17, and the billing-archive purge) must remove the tenant's
 * whole storage prefix t/<tenantId>/ — ZIP caches, exports, HLS segments,
 * gallery/brand/appearance/page assets — not only the keys still listed in
 * File/Rendition rows. They use the same worker task as the super-admin
 * delete (cleanup_tenant).
 *
 * - The cleanup job is queued BEFORE the DB cascade: it only needs the
 *   tenant id, so it cannot depend on rows the cascade removes.
 * - If queueing fails, the run throws before anything is deleted or
 *   mailed; the tenant stays due and the next sweeper tick retries.
 * - After the cascade the job is queued once more (best effort) to catch
 *   objects written by in-flight jobs in between.
 * - The "your data is deleted" mail goes out only after the cascade.
 */

const TENANT = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";
const calls = vi.hoisted(() => [] as string[]);

const m = vi.hoisted(() => ({
  tenantFindUnique: vi.fn(),
  tenantDelete: vi.fn(),
  fileFindMany: vi.fn(),
  enqueueTenant: vi.fn(),
  deleteObject: vi.fn(),
  sendMail: vi.fn(),
  logEvent: vi.fn(),
}));

vi.mock("../db.js", () => ({
  prisma: {
    billingSubscription: { fields: { readOnlySince: { __field: "readOnlySince" } } },
    // The deletions use a conditional deleteMany (see
    // tenant-deletion.race.test.ts); the billing purge wraps it in a
    // transaction after a row lock.
    tenant: { findUnique: m.tenantFindUnique, findFirst: async () => ({ id: TENANT }), deleteMany: m.tenantDelete },
    file: { findMany: m.fileFindMany },
    user: { findMany: async () => [] },
    $queryRaw: async () => [],
    $transaction: async (ops: Promise<unknown>[]) => {
      const out: unknown[] = [];
      for (const op of ops) out.push(await op);
      return out;
    },
  },
}));
// The real storage-cleanup helper runs; only the queue is replaced.
vi.mock("./queue.js", () => ({
  Queues: { CLEANUP: "lumio:jobs:cleanup" },
  enqueue: (_queue: string, job: { type: string; tenantId: string }) =>
    job.type === "cleanup_tenant" ? m.enqueueTenant(job.tenantId) : Promise.resolve("x"),
}));
vi.mock("./storage.js", () => ({ deleteObject: m.deleteObject }));
vi.mock("./audit.js", () => ({ logEvent: m.logEvent }));
vi.mock("./stripe-service.js", () => ({
  cancelSubscriptionImmediately: async () => ({ canceled: false, reason: "ok" }),
}));
vi.mock("./early-deletion-refund.js", () => ({ refundEarlyDeletion: async () => {} }));
vi.mock("./mail.js", () => ({
  sendMail: m.sendMail,
  tmplDeletionRequested: () => ({ subject: "s", html: "h", text: "t" }),
  tmplDeletionCancelled: () => ({ subject: "s", html: "h", text: "t" }),
  tmplDeletionExecuted: () => ({ subject: "s", html: "h", text: "t" }),
}));
vi.mock("./mail-i18n.js", () => ({ normalizeLocale: () => "en" }));
vi.mock("../logger.js", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}));
vi.mock("../config.js", () => ({ config: { PUBLIC_URL: "http://localhost" } }));

import { executeHardDeletion, purgeArchivedTenant } from "./tenant-deletion.js";

function tenantRow(status: string) {
  return {
    id: TENANT,
    name: "Studio",
    status,
    selfDeletionScheduledFor: new Date(Date.now() - 1000),
    stripeCustomerId: null,
    watermarkImageKey: `t/${TENANT}/watermark.png`,
    users: [{ email: "owner@example.test", name: "O", locale: "en" }],
    subscription: {
      readOnlySince: new Date(Date.now() - 400 * 86_400_000),
      archivedSince: new Date(Date.now() - 300 * 86_400_000),
      purgeScheduledFor: new Date(Date.now() - 1000),
    },
  };
}

const paths = [
  { name: "executeHardDeletion", run: executeHardDeletion, status: "pending_deletion" },
  { name: "purgeArchivedTenant", run: purgeArchivedTenant, status: "active" },
] as const;

beforeEach(() => {
  calls.length = 0;
  for (const fn of Object.values(m)) fn.mockReset();
  m.enqueueTenant.mockImplementation(async (id: string) => {
    calls.push(`enqueue:${id}`);
  });
  m.tenantDelete.mockImplementation(async () => {
    calls.push("cascade");
    return { count: 1 };
  });
  m.sendMail.mockImplementation(async () => {
    calls.push("mail");
  });
  m.fileFindMany.mockResolvedValue([
    { storageKey: `t/${TENANT}/g/x/orig/f/a.jpg`, renditions: [{ storageKey: `t/${TENANT}/g/x/r/f/thumb.webp` }] },
  ]);
  m.deleteObject.mockResolvedValue(undefined);
  m.logEvent.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

for (const p of paths) {
  describe(p.name, () => {
    beforeEach(() => {
      m.tenantFindUnique.mockResolvedValue(tenantRow(p.status));
    });

    it("queues the prefix cleanup with the tenant id before the cascade", async () => {
      const r = await p.run(TENANT);
      expect(r.status).toBe("deleted");
      expect(m.enqueueTenant).toHaveBeenCalledWith(TENANT);
      expect(calls.indexOf(`enqueue:${TENANT}`)).toBeLessThan(calls.indexOf("cascade"));
    });

    it("queues it again after the cascade for objects written in between", async () => {
      await p.run(TENANT);
      expect(calls.filter((c) => c === `enqueue:${TENANT}`)).toHaveLength(2);
      expect(calls.lastIndexOf(`enqueue:${TENANT}`)).toBeGreaterThan(calls.indexOf("cascade"));
    });

    it("mails the owners only after the cascade", async () => {
      await p.run(TENANT);
      expect(calls.indexOf("mail")).toBeGreaterThan(calls.indexOf("cascade"));
    });

    it("fails without deleting or mailing anything when queueing fails", async () => {
      m.enqueueTenant.mockRejectedValue(new Error("redis down"));
      await expect(p.run(TENANT)).rejects.toThrow("redis down");
      expect(m.tenantDelete).not.toHaveBeenCalled();
      expect(m.sendMail).not.toHaveBeenCalled();
      expect(m.deleteObject).not.toHaveBeenCalled();
      expect(m.logEvent).not.toHaveBeenCalled();
    });

    it("is retried by the next run after a queue failure", async () => {
      m.enqueueTenant.mockRejectedValueOnce(new Error("redis down"));
      await expect(p.run(TENANT)).rejects.toThrow();
      const r = await p.run(TENANT);
      expect(r.status).toBe("deleted");
      expect(m.tenantDelete).toHaveBeenCalledTimes(1);
      expect(m.sendMail).toHaveBeenCalledTimes(1);
    });

    it("still reports deleted when only the second, post-cascade queueing fails", async () => {
      let n = 0;
      m.enqueueTenant.mockImplementation(async () => {
        n++;
        if (n === 2) throw new Error("redis blip");
      });
      const r = await p.run(TENANT);
      expect(r.status).toBe("deleted");
      expect(m.tenantDelete).toHaveBeenCalledTimes(1);
    });

    it("is a no-op once the tenant is gone (second sweeper run)", async () => {
      m.tenantFindUnique.mockResolvedValue(null);
      const r = await p.run(TENANT);
      expect(r).toMatchObject({ status: "skipped", reason: "not_found" });
      expect(m.enqueueTenant).not.toHaveBeenCalled();
      expect(m.tenantDelete).not.toHaveBeenCalled();
    });

    // The cascade can fail (e.g. a foreign key restriction). Then the
    // tenant lives on, so none of its objects may have been deleted: known
    // keys are removed only after the cascade went through.
    it("deletes no object and sends no mail when the cascade fails", async () => {
      m.tenantDelete.mockRejectedValue(new Error("P2003 foreign key"));
      await expect(p.run(TENANT)).rejects.toThrow("P2003");
      expect(m.deleteObject).not.toHaveBeenCalled();
      expect(m.sendMail).not.toHaveBeenCalled();
    });

    // Every File/Rendition key and the watermark live under t/<tenantId>/,
    // so the prefix job removes them. Deleting them one by one after the
    // cascade only delayed mail and audit (minutes for a large tenant).
    it("deletes no object itself; the prefix job covers every key", async () => {
      await p.run(TENANT);
      expect(m.deleteObject).not.toHaveBeenCalled();
      expect(m.fileFindMany).not.toHaveBeenCalled();
    });

    it("audits and mails directly after the cascade and the second enqueue", async () => {
      m.logEvent.mockImplementation(async () => {
        calls.push("audit");
      });
      await p.run(TENANT);
      expect(calls).toEqual([
        `enqueue:${TENANT}`,
        "cascade",
        `enqueue:${TENANT}`,
        "audit",
        "mail",
      ]);
    });

    it("gives up instead of hanging when Redis never answers", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      m.enqueueTenant.mockReturnValue(new Promise(() => {}));
      const outcome = p.run(TENANT).then(
        () => "resolved",
        (err: Error) => err.message
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await outcome).toMatch(/timed out/);
      expect(m.tenantDelete).not.toHaveBeenCalled();
    });

    it("records the prefix cleanup in the audit event", async () => {
      await p.run(TENANT);
      const ev = m.logEvent.mock.calls.at(-1)![0];
      expect(ev.targetId).toBe(TENANT);
      expect(ev.payload.storagePrefix).toBe(`t/${TENANT}/`);
    });
  });
}
