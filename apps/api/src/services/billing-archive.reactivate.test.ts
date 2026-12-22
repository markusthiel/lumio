import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The billing archive never touches a studio that is active again, and a
 * reactivation undoes exactly what billing did. The rules run in the
 * database (conditional writes, row lock), so the test checks the conditions
 * and the order; the worker has the same rules, tested against Postgres in
 * apps/worker/tests/test_subscription_lifecycle.py.
 */

const TENANT = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";
const m = vi.hoisted(() => ({
  sub: { archivedSince: null as Date | null },
  counts: {} as Record<string, number>,
  files: [] as { id: string; kind: string; galleryId: string }[],
  fileQueries: [] as unknown[],
  writes: [] as [string, unknown][],
  calls: [] as string[],
  enqueue: vi.fn(),
  sendMail: vi.fn(),
  archivedMail: vi.fn((opts: { reactivateUrl: string; purgeDate: Date }): object => ({
    text: opts.reactivateUrl,
  })),
  deleteObject: vi.fn(),
  subFindMany: vi.fn(),
  config: {
    BILLING_ARCHIVE_AFTER_DAYS: 30,
    BILLING_PURGE_AFTER_MONTHS: 12,
    PUBLIC_URL: "https://studio.lumio.example",
    DEPLOYMENT_MODE: "multi",
    LUMIO_DOMAIN_BASE: "lumio.example",
  },
  /** Answer of the row lock: is the studio still archived? */
  locked: [] as unknown[],
  renditions: [] as { id: string; storageKey: string }[],
}));

function updateMany(name: string) {
  return async (args: unknown) => {
    m.writes.push([name, args]);
    return { count: m.counts[name] ?? 0 };
  };
}

vi.mock("../db.js", () => {
  const prisma = {
    billingSubscription: {
      fields: { readOnlySince: { __field: "readOnlySince" } },
      findUnique: async () => ({ ...m.sub }),
      findMany: m.subFindMany,
      updateMany: updateMany("sub"),
    },
    tenant: { updateMany: updateMany("tenant") },
    gallery: { updateMany: updateMany("gallery") },
    file: {
      findMany: async (args: unknown) => {
        m.fileQueries.push(args);
        return m.files;
      },
    },
    rendition: {
      findMany: async ({ take }: { take: number }) => m.renditions.slice(0, take),
      deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        m.calls.push("rows");
        m.renditions = m.renditions.filter((r) => !where.id.in.includes(r.id));
      },
    },
    $queryRaw: async () => {
      m.calls.push("lock");
      return m.locked;
    },
    $transaction: async (arg: unknown) =>
      typeof arg === "function" ? arg(prisma) : Promise.all(arg as Promise<unknown>[]),
  };
  return { prisma };
});
vi.mock("./queue.js", () => ({ enqueue: m.enqueue, Queues: { BACKFILL: "backfill" } }));
vi.mock("./storage.js", () => ({ deleteObject: m.deleteObject }));
vi.mock("./audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("./mail.js", () => ({ sendMail: m.sendMail, tmplBillingArchived: m.archivedMail }));
vi.mock("./mail-i18n.js", () => ({ normalizeLocale: () => "en" }));
vi.mock("../logger.js", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {} },
}));
vi.mock("../config.js", () => ({
  config: m.config,
}));

import {
  dropArchivedDerivatives,
  liftBillingRestrictions,
  markDueArchives,
} from "./billing-archive.js";

beforeEach(() => {
  m.sub.archivedSince = null;
  m.counts = {};
  m.files = [{ id: "f1", kind: "image", galleryId: "g1" }];
  m.fileQueries.length = 0;
  m.writes.length = 0;
  m.calls.length = 0;
  m.locked = [{}];
  m.renditions = [];
  m.enqueue.mockReset().mockResolvedValue("1-0");
  m.sendMail.mockReset().mockResolvedValue(undefined);
  m.deleteObject.mockReset().mockImplementation(async () => void m.calls.push("object"));
  m.subFindMany.mockReset().mockResolvedValue([{ tenantId: TENANT }]);
});

const subWrites = () =>
  m.writes.filter(([name]) => name === "sub").map(([, a]) => (a as { data: object }).data);

describe("liftBillingRestrictions", () => {
  it("lifts only what billing did", async () => {
    await liftBillingRestrictions(TENANT);
    expect(m.writes).toContainEqual([
      "tenant",
      {
        where: { id: TENANT, status: "suspended", billingSuspendedAt: { not: null } },
        data: {
          status: "active",
          billingSuspendedAt: null,
          billingPurgeAt: null,
          billingPurgeNoticeMailedAt: null,
          billingPurgeFinalMailedAt: null,
          billingPurgeMailedTo: [],
        },
      },
    ]);
    expect(m.writes).toContainEqual([
      "gallery",
      {
        where: { tenantId: TENANT, status: "archived", billingArchivedAt: { not: null } },
        data: { status: "live", billingArchivedAt: null },
      },
    ]);
    expect(m.writes[0]).toEqual([
      "sub",
      {
        where: { tenantId: TENANT },
        data: { readOnlySince: null, reclaimGraceAt: null },
      },
    ]);
    expect(m.enqueue).not.toHaveBeenCalled();
  });

  it("rebuilds the previews after an archive", async () => {
    m.sub.archivedSince = new Date();
    m.enqueue.mockImplementation(async () => {
      // Nothing may delete previews any more, but the flag still says that
      // they have to be rebuilt.
      expect(subWrites()).toEqual([{ readOnlySince: null, reclaimGraceAt: null }]);
      return "1-0";
    });
    await liftBillingRestrictions(TENANT);
    expect(m.enqueue).toHaveBeenCalledTimes(1);
    expect(subWrites()[1]).toMatchObject({ archivedSince: null, purgeScheduledFor: null });
  });

  it("keeps the archive flag when the queue fails, so the billing run repeats it", async () => {
    m.sub.archivedSince = new Date();
    m.enqueue.mockRejectedValue(new Error("no redis"));
    await liftBillingRestrictions(TENANT);
    expect(subWrites()).toEqual([{ readOnlySince: null, reclaimGraceAt: null }]);
  });

  it("queues every kind with its own job, hidden files included", async () => {
    m.sub.archivedSince = new Date();
    m.files = ["image", "raw", "pdf", "video"].map((kind) => ({ id: kind, kind, galleryId: "g1" }));
    await liftBillingRestrictions(TENANT);
    expect(m.enqueue.mock.calls.map(([, job]) => [job.fileId, job.type])).toEqual([
      ["image", "process_file"],
      ["raw", "process_raw"],
      ["pdf", "process_pdf"],
      ["video", "process_video"],
    ]);
    expect(m.fileQueries[0]).toMatchObject({
      where: { status: { in: ["ready", "failed", "hidden"] } },
    });
  });
});

describe("dropArchivedDerivatives", () => {
  const some = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `r${i}`, storageKey: `k${i}` }));

  it("only looks at studios archived in the current read-only phase", async () => {
    m.subFindMany.mockResolvedValue([]);
    await dropArchivedDerivatives();
    expect(m.subFindMany.mock.calls[0][0].where).toEqual({
      readOnlySince: { not: null },
      archivedSince: { not: null, gte: { __field: "readOnlySince" } },
    });
  });

  it("deletes nothing when the studio was reactivated since the list was read", async () => {
    m.renditions = some(3);
    m.locked = [];
    await dropArchivedDerivatives();
    expect(m.deleteObject).not.toHaveBeenCalled();
    expect(m.renditions).toHaveLength(3);
  });

  it("stops when the studio is reactivated between two batches", async () => {
    m.renditions = some(250);
    m.deleteObject.mockImplementation(async () => {
      m.locked = []; // committed right after this batch
    });
    await dropArchivedDerivatives();
    expect(m.deleteObject).toHaveBeenCalledTimes(100);
    expect(m.renditions).toHaveLength(150);
  });

  it("removes the previews of an archived studio, each batch under the lock", async () => {
    m.renditions = some(101);
    await dropArchivedDerivatives();
    expect(m.renditions).toHaveLength(0);
    expect(m.calls.filter((c) => c !== "object")).toEqual(["lock", "rows", "lock", "rows"]);
    expect(m.calls[0]).toBe("lock");
  });
});

describe("markDueArchives", () => {
  const readOnlySince = new Date(Date.now() - 31 * 86_400_000);
  beforeEach(() => {
    m.subFindMany.mockResolvedValue([
      { tenantId: TENANT, readOnlySince, tenant: { name: "S", slug: "studio-a", customDomain: null, users: [{ email: "o@example.test" }] } },
    ]);
  });

  it("does not archive or mail a studio that paid since the list was read", async () => {
    m.counts.sub = 0;
    await markDueArchives();
    expect(m.writes[0][1]).toMatchObject({
      where: { tenantId: TENANT, readOnlySince, archivedSince: null, tenant: { status: "active" } },
    });
    expect(m.sendMail).not.toHaveBeenCalled();
  });

  it("archives and mails a studio that is still read-only", async () => {
    m.counts.sub = 1;
    await markDueArchives();
    expect(m.sendMail).toHaveBeenCalledTimes(1);
    // The studio's own host: the central one has no sign-in form, and a
    // session there would not count on the studio's host.
    expect(m.sendMail.mock.calls[0][0].text).toBe(
      "https://studio-a.lumio.example/studio/billing"
    );
  });

  // The billing run suspends it now, and it is deleted 90 days after that.
  it.each([[12], [1]])(
    "names the date a suspended studio is deleted, not the one after %i months",
    async (months) => {
      m.config.BILLING_PURGE_AFTER_MONTHS = months;
      m.archivedMail.mockReset().mockReturnValue({});
      m.counts.sub = 1;
      await markDueArchives();
      m.config.BILLING_PURGE_AFTER_MONTHS = 12;
      const told: Date = m.archivedMail.mock.calls[0][0].purgeDate;
      const expected = Date.now() + 90 * 86_400_000;
      expect(Math.abs(told.getTime() - expected)).toBeLessThan(60_000);
      // Never deleted earlier than the owners were told.
      expect(subWrites()[0]).toMatchObject({
        purgeScheduledFor: expect.any(Date),
        purgeDateAnnounced: false,
      });
      const { purgeScheduledFor } = subWrites()[0] as { purgeScheduledFor: Date };
      expect(purgeScheduledFor.getTime()).toBeGreaterThanOrEqual(told.getTime());
    }
  );
});
