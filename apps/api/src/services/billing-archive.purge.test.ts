import { describe, expect, it, vi } from "vitest";

/**
 * purgeDueArchives selects the same studios that purgeArchivedTenant's
 * conditional delete accepts. A studio whose subscription is active again
 * (readOnlySince cleared) while its archive flags are still set — e.g.
 * clearArchiveOnReactivation failed after the Stripe sync — is not purged;
 * selecting it anyway would skip it on every tick and take a slot of the
 * per-tick limit.
 */

const findMany = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    billingSubscription: {
      findMany,
      fields: { readOnlySince: { __field: "readOnlySince" } },
    },
  },
}));
vi.mock("./queue.js", () => ({ enqueue: vi.fn(), Queues: {} }));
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

import { purgeDueArchives } from "./billing-archive.js";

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
