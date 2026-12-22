import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * After an archived studio is reactivated, every file whose versions were
 * removed is processed again, each by the job for its kind: process_file
 * cannot read RAW files, and would keep only one page of a PDF.
 */

const fileFindMany = vi.hoisted(() => vi.fn());
const enqueue = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    billingSubscription: {
      findUnique: async () => ({ archivedSince: new Date() }),
      updateMany: async () => ({ count: 1 }),
    },
    tenant: { updateMany: async () => ({ count: 0 }) },
    gallery: { updateMany: async () => ({ count: 0 }) },
    $transaction: async (ops: Promise<unknown>[]) => Promise.all(ops),
    file: { findMany: fileFindMany },
  },
}));
vi.mock("./queue.js", () => ({ enqueue, Queues: { BACKFILL: "backfill" } }));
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
vi.mock("../config.js", () => ({ config: { PUBLIC_URL: "http://localhost" } }));

import { liftBillingRestrictions } from "./billing-archive.js";

describe("liftBillingRestrictions", () => {
  beforeEach(() => {
    enqueue.mockReset().mockResolvedValue("1-0");
    fileFindMany.mockReset().mockResolvedValue([]);
  });

  it.each([
    ["image", "process_file"],
    ["heic", "process_file"],
    ["raw", "process_raw"],
    ["pdf", "process_pdf"],
    ["video", "process_video"],
  ])("queues %s files as %s", async (kind, type) => {
    fileFindMany.mockResolvedValue([{ id: "f1", kind, galleryId: "g1" }]);
    await liftBillingRestrictions("t1");
    expect(enqueue.mock.calls).toEqual([
      ["backfill", { type, fileId: "f1", tenantId: "t1", galleryId: "g1" }],
    ]);
  });

  it("includes hidden files, their versions were removed as well", async () => {
    await liftBillingRestrictions("t1");
    expect(fileFindMany.mock.calls[0][0].where.status.in).toEqual(
      expect.arrayContaining(["ready", "failed", "hidden"])
    );
  });
});
