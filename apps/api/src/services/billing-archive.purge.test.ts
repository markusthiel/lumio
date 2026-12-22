import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * purgeDueArchives selects the same studios that purgeArchivedTenant's
 * conditional delete accepts. A studio whose subscription is active again
 * (readOnlySince cleared) while its archive flags are still set — e.g.
 * clearArchiveOnReactivation failed after the Stripe sync — is not purged;
 * selecting it anyway would skip it on every tick and take a slot of the
 * per-tick limit.
 */

const findMany = vi.hoisted(() => vi.fn());
const updateMany = vi.hoisted(() => vi.fn());
const enqueue = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    billingSubscription: {
      findMany,
      updateMany,
      fields: { readOnlySince: { __field: "readOnlySince" } },
    },
    file: { findMany: async () => [{ id: "f1", kind: "image", galleryId: "g1" }] },
  },
}));
vi.mock("./queue.js", () => ({ enqueue, Queues: {} }));
vi.mock("./storage.js", () => ({ deleteObject: vi.fn() }));
vi.mock("./audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("./mail.js", () => ({
  sendMail: vi.fn(),
  tmplBillingArchived: vi.fn(),
  tmplBillingPurgeReminder: vi.fn(),
}));
vi.mock("./mail-i18n.js", () => ({ normalizeLocale: () => "en" }));
vi.mock("../logger.js", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}));
vi.mock("../config.js", () => ({ config: { PUBLIC_URL: "http://localhost", BILLING_ARCHIVE_AFTER_DAYS: 30 } }));

import {
  clearStaleArchives,
  dropArchivedDerivatives,
  purgeDueArchives,
  sendPurgeReminders,
} from "./billing-archive.js";

beforeEach(() => {
  for (const m of [findMany, updateMany, enqueue]) m.mockReset();
});

/** The archive belongs to the current read-only phase. */
const CURRENT = {
  archivedSince: { not: null, gte: { __field: "readOnlySince" } },
  readOnlySince: { not: null },
};

describe("a studio reactivated through Stripe that keeps its archive flags", () => {
  it.each([
    ["loses no previews", dropArchivedDerivatives],
    ["gets no deletion reminder", sendPurgeReminders],
  ])("%s", async (_n, run) => {
    findMany.mockResolvedValue([]);
    await run();
    expect(findMany.mock.calls[0][0].where).toMatchObject(CURRENT);
  });

  const STALE = {
    archivedSince: { not: null },
    OR: [
      { readOnlySince: null },
      { archivedSince: { lt: { __field: "readOnlySince" } } },
    ],
  };

  it("has the flags cleared and its previews made again", async () => {
    findMany.mockResolvedValue([{ tenantId: "t1", readOnlySince: null }]);
    updateMany.mockResolvedValue({ count: 1 });
    await clearStaleArchives();
    expect(findMany.mock.calls[0][0].where).toEqual(STALE);
    expect(updateMany).toHaveBeenCalledWith({
      where: { tenantId: "t1", ...STALE },
      data: expect.objectContaining({ archivedSince: null, purgeScheduledFor: null }),
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("is handled by one API process only", async () => {
    findMany.mockResolvedValue([{ tenantId: "t1", readOnlySince: null }]);
    updateMany.mockResolvedValue({ count: 0 });
    await clearStaleArchives();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ["not made again if it is due for the archive again", 31, 0],
    ["made again if it lapsed only recently", 2, 1],
  ])("lapsed again: previews are %s", async (_n, days, jobs) => {
    const readOnlySince = new Date(Date.now() - days * 86_400_000);
    findMany.mockResolvedValue([{ tenantId: "t1", readOnlySince }]);
    updateMany.mockResolvedValue({ count: 1 });
    await clearStaleArchives();
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(jobs);
  });

  it("does not stop at a studio that fails", async () => {
    findMany.mockResolvedValue([
      { tenantId: "t1", readOnlySince: null },
      { tenantId: "t2", readOnlySince: null },
    ]);
    updateMany.mockRejectedValueOnce(new Error("db")).mockResolvedValue({ count: 1 });
    await clearStaleArchives();
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});

describe("purgeDueArchives", () => {
  it("only selects archived studios whose subscription is still inactive", async () => {
    findMany.mockResolvedValue([]);
    await purgeDueArchives();
    const where = findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({
      // The archive must belong to the current read-only phase: a studio
      // reactivated through Stripe keeps its old archive flags, and after a
      // new lapse the old purge date must not apply.
      archivedSince: { not: null, gte: { __field: "readOnlySince" } },
      readOnlySince: { not: null },
      purgeScheduledFor: { not: null },
      tenant: { status: "active" },
    });
  });
});
