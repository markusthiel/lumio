import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * restartReadOnlyPhase: a studio whose suspension a super admin lifts without
 * a paid subscription stays read-only, but the deadlines for suspension,
 * archive and purge start over. Otherwise they would hit within minutes.
 *
 * deadlinesAfterDeletionCancel: an owner who takes the studio back only gets
 * the time back that the deletion was pending. Otherwise requesting and
 * cancelling would keep an unpaid studio online for ever.
 */

const TENANT = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";
const db = vi.hoisted(() => ({ sub: null as Record<string, unknown> | null }));
const enqueue = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    billingSubscription: {
      findUnique: async () => (db.sub ? { ...db.sub } : null),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: object }) => {
        expect(where).toMatchObject({ tenantId: TENANT, readOnlySince: { not: null } });
        if (!db.sub?.readOnlySince) return { count: 0 };
        Object.assign(db.sub, data);
        return { count: 1 };
      },
    },
    file: { findMany: async () => [{ id: "f1", kind: "image", galleryId: "g1" }] },
  },
}));
vi.mock("./queue.js", () => ({ enqueue, Queues: { BACKFILL: "backfill" } }));
vi.mock("./storage.js", () => ({ deleteObject: vi.fn() }));
vi.mock("./audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("./mail.js", () => ({}));
vi.mock("./mail-i18n.js", () => ({ normalizeLocale: () => "en" }));
vi.mock("../logger.js", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {} },
}));
vi.mock("../config.js", () => ({ config: {} }));

import { deadlinesAfterDeletionCancel, restartReadOnlyPhase } from "./billing-archive.js";

const OLD = new Date(Date.now() - 400 * 86_400_000);

beforeEach(() => enqueue.mockReset().mockResolvedValue("1-0"));

describe("restartReadOnlyPhase", () => {
  it("restarts the clock and clears the archive and purge dates", async () => {
    db.sub = {
      readOnlySince: OLD,
      archivedSince: OLD,
      purgeScheduledFor: OLD,
      archiveNoticeMailedAt: OLD,
      purgeReminderMailedAt: OLD,
    };
    await restartReadOnlyPhase(TENANT);
    expect(Date.now() - (db.sub.readOnlySince as Date).getTime()).toBeLessThan(5_000);
    expect(db.sub).toMatchObject({
      archivedSince: null,
      purgeScheduledFor: null,
      archiveNoticeMailedAt: null,
      purgeReminderMailedAt: null,
    });
    // The archive had dropped the previews; the galleries are back online.
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("fails and stays repeatable when the queue is down", async () => {
    db.sub = { readOnlySince: OLD, archivedSince: OLD };
    enqueue.mockRejectedValueOnce(new Error("no redis"));
    await expect(restartReadOnlyPhase(TENANT)).rejects.toThrow("no redis");
    // Still marked, but no longer part of the current phase: nothing is
    // dropped or purged on the old dates.
    expect(db.sub.archivedSince).toBe(OLD);
    expect((db.sub.readOnlySince as Date) > OLD).toBe(true);

    await restartReadOnlyPhase(TENANT);
    expect(db.sub.archivedSince).toBeNull();
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it("does not regenerate previews that were never dropped", async () => {
    db.sub = { readOnlySince: OLD, archivedSince: null };
    await restartReadOnlyPhase(TENANT);
    expect((db.sub.readOnlySince as Date) > OLD).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("does not make a paying studio read-only", async () => {
    db.sub = { readOnlySince: null, archivedSince: null };
    await restartReadOnlyPhase(TENANT);
    expect(db.sub.readOnlySince).toBeNull();
  });
});

describe("deadlinesAfterDeletionCancel", () => {
  const DAY = 86_400_000;
  const T0 = new Date("2026-06-01T00:00:00Z").getTime();
  const day = (n: number) => new Date(T0 + n * DAY);
  const row = (o: object = {}) => ({
    readOnlySince: day(0),
    archivedSince: null as Date | null,
    purgeScheduledFor: null as Date | null,
    reclaimGraceAt: null as Date | null,
    ...o,
  });

  it("moves the dates only by the time the deletion was pending", () => {
    const r = deadlinesAfterDeletionCancel(row(), day(10), day(15));
    expect(r).toEqual({ readOnlySince: day(5) });
  });

  it("moves the archive and purge dates along", () => {
    const sub = row({
      archivedSince: day(1),
      purgeScheduledFor: day(300),
      reclaimGraceAt: day(2),
    });
    expect(deadlinesAfterDeletionCancel(sub, day(100), day(140))).toEqual({
      readOnlySince: day(40),
      archivedSince: day(41),
      purgeScheduledFor: day(340),
    });
  });

  it("counts from the start of read-only when that came during the wait", () => {
    const sub = row({ readOnlySince: day(12) });
    expect(deadlinesAfterDeletionCancel(sub, day(10), day(20)).readOnlySince).toEqual(day(20));
  });

  it("changes nothing for a paying studio", () => {
    const sub = row({ readOnlySince: null });
    expect(deadlinesAfterDeletionCancel(sub, day(10), day(20))).toEqual({});
  });

  it("does not add time for requesting and cancelling again and again", () => {
    let sub = row();
    // Every second day, pending for an hour; the studio is usable in between.
    let usable = 0;
    let now = T0;
    for (let i = 0; i < 40; i++) {
      now += 2 * DAY;
      usable += 2 * DAY;
      const requested = new Date(now);
      now += DAY / 24;
      sub = { ...sub, ...deadlinesAfterDeletionCancel(sub, requested, new Date(now)) };
      const used = now - sub.readOnlySince!.getTime();
      // At most the one-time week is given back.
      expect(usable - used).toBeLessThanOrEqual(7 * DAY);
    }
    expect(now - sub.readOnlySince!.getTime()).toBeGreaterThan(70 * DAY);
  });

  it("gives a studio close to its suspension or purge one week, once", () => {
    const sub = row({ archivedSince: day(30), purgeScheduledFor: day(365) });
    const first = deadlinesAfterDeletionCancel(sub, day(364), day(364));
    expect(first).toEqual({
      readOnlySince: day(364 - 23),
      archivedSince: day(364 - 23),
      purgeScheduledFor: day(371),
      reclaimGraceAt: day(364),
    });

    const again = { ...sub, ...first };
    for (const n of [365, 368, 370.9]) {
      expect(deadlinesAfterDeletionCancel(again, day(n), day(n))).toMatchObject({
        purgeScheduledFor: day(371),
      });
    }
  });
});
