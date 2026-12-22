import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Final deletion of studios suspended by billing, against a real Postgres:
 * the rules are conditions, field comparisons and locks in the database, and
 * a mistake here deletes a customer's photos.
 *
 * Needs LUMIO_TEST_MIGRATED_DATABASE_URL, migrated with
 * `npx prisma migrate deploy`; skipped without it. Mails, Stripe and the
 * storage cleanup are replaced.
 */
const URL = vi.hoisted(() => {
  const url = process.env.LUMIO_TEST_MIGRATED_DATABASE_URL;
  if (url) process.env.DATABASE_URL = url;
  return url;
});

const m = vi.hoisted(() => ({
  sendMail: vi.fn(),
  cleanup: vi.fn(),
  cancelStripe: vi.fn(),
}));
vi.mock("./mail.js", async (original) => ({
  ...(await original<typeof import("./mail.js")>()),
  sendMail: m.sendMail,
}));
vi.mock("./storage-cleanup.js", async (original) => ({
  ...(await original<typeof import("./storage-cleanup.js")>()),
  enqueueTenantStorageCleanup: m.cleanup,
}));
vi.mock("./stripe-service.js", () => ({ cancelSubscriptionImmediately: m.cancelStripe }));
vi.mock("./queue.js", () => ({ Queues: {}, enqueue: vi.fn() }));

import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { liftBillingRestrictions } from "./billing-archive.js";
import {
  purgeSuspendedStudios,
  sendSuspensionPurgeReminders,
} from "./suspension-purge.js";
import { cancelDeletion, purgeSuspendedTenant } from "./tenant-deletion.js";

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const NOTHING = {
  billingSuspendedAt: null,
  billingPurgeAt: null,
  billingPurgeNoticeMailedAt: null,
  billingPurgeFinalMailedAt: null,
  billingPurgeMailedTo: [],
};

describe.skipIf(!URL)("studios suspended by billing", () => {
  let planId: string;
  let id: string;

  beforeAll(async () => {
    const plan = await prisma.billingPlan.upsert({
      where: { slug: "purge-test" },
      create: { slug: "purge-test", name: "P" } as never,
      update: {},
    });
    planId = plan.id;
  });

  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { slug: { startsWith: "purge-" } } });
    await prisma.billingPlan.deleteMany({ where: { slug: "purge-test" } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    m.sendMail.mockReset().mockResolvedValue(true);
    m.cleanup.mockReset().mockResolvedValue(undefined);
    m.cancelStripe.mockReset().mockResolvedValue({ canceled: false, reason: "ok" });
    await prisma.tenant.deleteMany({ where: { slug: { startsWith: "purge-" } } });
    id = await studio(0);
  });

  /** A studio billing suspended `days` ago, after 30 days in read-only. */
  async function studio(days: number, owners = 1): Promise<string> {
    const tenantId = randomUUID();
    await prisma.tenant.create({
      data: {
        id: tenantId,
        slug: `purge-${tenantId}`,
        name: "Studio",
        status: "suspended",
        billingSuspendedAt: ago(days),
        users: {
          create: Array.from({ length: owners }, (_, i) => ({
            email: `owner${i}@${tenantId}.test`,
            passwordHash: "x",
            role: "owner",
          })),
        },
        subscription: {
          create: {
            planId,
            status: "canceled",
            billingInterval: "monthly",
            readOnlySince: ago(days + 30),
          },
        },
      },
    });
    return tenantId;
  }

  const set = (data: object) => prisma.tenant.update({ where: { id }, data });
  const get = () => prisma.tenant.findUnique({ where: { id } });
  const setSub = (data: object) =>
    prisma.billingSubscription.update({ where: { tenantId: id }, data });
  const requestedDeletion = () =>
    set({
      status: "pending_deletion",
      selfDeletionRequestedAt: new Date(),
      selfDeletionScheduledFor: ago(-14),
    });
  /** Lets `days` pass: every stored time moves back. */
  async function wait(days: number) {
    const back = (d: Date | null) => d && new Date(d.getTime() - days * DAY);
    const t = (await get())!;
    const was = t.billingSuspendedAt?.getTime();
    const now = back(t.billingSuspendedAt);
    await set({
      billingSuspendedAt: now,
      billingPurgeAt: back(t.billingPurgeAt),
      billingPurgeNoticeMailedAt: back(t.billingPurgeNoticeMailedAt),
      billingPurgeFinalMailedAt: back(t.billingPurgeFinalMailedAt),
      billingPurgeMailedTo: t.billingPurgeMailedTo.map((k) =>
        k.replace(String(was), String(now?.getTime()))
      ),
    });
    const sub = await prisma.billingSubscription.findUniqueOrThrow({
      where: { tenantId: id },
    });
    await setSub({
      readOnlySince: back(sub.readOnlySince),
      purgeScheduledFor: back(sub.purgeScheduledFor),
    });
  }
  async function sweep() {
    await sendSuspensionPurgeReminders();
    await purgeSuspendedStudios();
  }
  const mails = () => m.sendMail.mock.calls.map(([x]) => x.to as string);
  /** Due for the deletion: both mails sent, the date reached. */
  async function due() {
    await set({
      billingSuspendedAt: ago(91),
      billingPurgeAt: ago(0.1),
      billingPurgeNoticeMailedAt: ago(31),
      billingPurgeFinalMailedAt: ago(8),
    });
    await prisma.billingSubscription.update({
      where: { tenantId: id },
      data: { readOnlySince: ago(121) },
    });
  }

  describe("schedule", () => {
    it("mails 30 and 7 days before, and deletes after 90 days", async () => {
      await wait(59);
      await sweep();
      expect(mails()).toHaveLength(0);

      await wait(1);
      await sweep();
      await sweep();
      expect(mails()).toHaveLength(1);
      const announced = (await get())!.billingPurgeAt!;
      expect(Math.abs(announced.getTime() - (Date.now() + 30 * DAY))).toBeLessThan(60_000);

      await wait(22.9);
      await sweep();
      expect(mails()).toHaveLength(1);
      await wait(0.1);
      await sweep();
      await sweep();
      expect(mails()).toHaveLength(2);

      await wait(6.9);
      await sweep();
      expect(await get()).not.toBeNull();
      await wait(0.2);
      await sweep();
      expect(await get()).toBeNull();
      expect(m.cancelStripe).toHaveBeenCalledWith(id, { refuseIfPaying: true });
      expect(mails()).toHaveLength(3); // the confirmation
    });

    it("moves the deletion back when the mails are late", async () => {
      await wait(200);
      await sweep();
      expect(mails()).toHaveLength(1);
      const first = (await get())!.billingPurgeAt!;
      expect(first.getTime()).toBeGreaterThan(Date.now() + 29.9 * DAY);

      await wait(50); // down again
      await sweep();
      expect(mails()).toHaveLength(2);
      expect((await get())!.billingPurgeAt!.getTime()).toBeGreaterThan(Date.now() + 6.9 * DAY);
      await wait(7.1);
      await sweep();
      expect(await get()).toBeNull();
    });

    it("names the date and links to the billing page", async () => {
      await wait(60);
      await sweep();
      const mail = m.sendMail.mock.calls[0][0];
      const date = (await get())!.billingPurgeAt!.toLocaleDateString("de-DE", {
        day: "2-digit", month: "long", year: "numeric",
      });
      expect(mail.text).toContain(date);
      expect(mail.text).toContain("/studio/billing");
    });

    it("links to the studio's own host, where the owner signs in", async () => {
      const customDomain = `${id}.example.test`;
      await set({ customDomain });
      await wait(60);
      await sweep();
      expect(m.sendMail.mock.calls[0][0].text).toContain(
        `://${customDomain}/studio/billing`
      );
    });
  });

  describe("a date the owners were told before the update", () => {
    const TOLD = 200; // days from the suspension
    const told = () => setSub({ purgeScheduledFor: ago(-TOLD), purgeDateAnnounced: true });

    it("is kept, with the reminders 30 and 7 days before it", async () => {
      await told();
      await wait(TOLD - 31);
      await sweep();
      expect(mails()).toHaveLength(0);
      await wait(1.1);
      await sweep();
      expect(mails()).toHaveLength(1);
      const { purgeScheduledFor } = await prisma.billingSubscription.findUniqueOrThrow({
        where: { tenantId: id },
      });
      const { billingPurgeAt } = (await get())!;
      expect(billingPurgeAt!.getTime() - purgeScheduledFor!.getTime()).toBeLessThan(0.2 * DAY);
      expect(billingPurgeAt! >= purgeScheduledFor!).toBe(true);
      await wait(21.9);
      await sweep();
      expect(mails()).toHaveLength(1);
      await wait(1.2);
      await sweep();
      expect(mails()).toHaveLength(2);
      await wait(5.7);
      await sweep();
      expect(await get()).not.toBeNull();
      await wait(1.4);
      await sweep();
      expect(await get()).toBeNull();
    });

    it("does not shorten the 90 days if it is earlier", async () => {
      await setSub({ purgeScheduledFor: ago(-10), purgeDateAnnounced: true });
      await wait(59);
      await sweep();
      expect(mails()).toHaveLength(0);
    });

    it("is never undercut, even if both mails were sent", async () => {
      await due();
      await setSub({ purgeScheduledFor: ago(-1), purgeDateAnnounced: true });
      expect((await purgeSuspendedTenant(id)).status).toBe("skipped");
      await setSub({ purgeScheduledFor: ago(0.1) });
      expect((await purgeSuspendedTenant(id)).status).toBe("deleted");
    });

    it("does not apply to dates stored since the update", async () => {
      await setSub({ purgeScheduledFor: ago(-TOLD) });
      await wait(60);
      await sweep();
      expect(mails()).toHaveLength(1);
    });

    it("ends with a payment", async () => {
      await setSub({ archivedSince: ago(0) });
      await told();
      await liftBillingRestrictions(id);
      expect(
        await prisma.billingSubscription.findUnique({ where: { tenantId: id } })
      ).toMatchObject({ purgeScheduledFor: null, purgeDateAnnounced: false });
    });

    it("moves with the other dates when a deletion is cancelled", async () => {
      await setSub({ archivedSince: ago(0) });
      await told();
      await requestedDeletion();
      await set({ selfDeletionRequestedAt: ago(5) });
      await cancelDeletion({ tenantId: id, cancelledById: randomUUID() });
      const sub = await prisma.billingSubscription.findUniqueOrThrow({ where: { tenantId: id } });
      expect(sub.purgeDateAnnounced).toBe(true);
      expect(sub.purgeScheduledFor!.getTime()).toBeGreaterThan(Date.now() + (TOLD + 4.9) * DAY);
    });

    it.each([
      ["told in this read-only phase", {}, true],
      ["not told yet", { archiveNoticeMailedAt: null }, false],
      ["no date", { purgeScheduledFor: null }, false],
      ["told in an earlier phase", { archivedSince: ago(200) }, false],
      ["paying again", { readOnlySince: null }, false],
    ])("is recognised by the migration: %s", async (_name, change, announced) => {
      await setSub({
        archivedSince: ago(20),
        archiveNoticeMailedAt: ago(20),
        purgeScheduledFor: ago(-300),
        ...change,
      });
      const sql = readFileSync(
        "prisma/migrations/20261222160100_suspension_purge/migration.sql",
        "utf8"
      );
      const update = sql.match(/^UPDATE "billing_subscriptions"[^;]*;/m)![0];
      await prisma.$executeRawUnsafe(update);
      const sub = await prisma.billingSubscription.findUniqueOrThrow({ where: { tenantId: id } });
      expect(sub.purgeDateAnnounced).toBe(announced);
    });
  });

  describe("a reactivation that failed halfway", () => {
    it("is logged, because the studio is not deleted", async () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
      const warned = () =>
        warn.mock.calls.filter(([o]) => (o as { tenantId?: string }).tenantId === id).length;
      await sweep();
      expect(warned()).toBe(0);
      await setSub({ readOnlySince: new Date(Date.now() + 1000) });
      await sweep();
      expect(warned()).toBe(1);
      await set({ billingSuspendedAt: null }); // by hand
      await sweep();
      expect(warned()).toBe(1);
      warn.mockRestore();
    });
  });

  describe("reminders that do not reach everybody", () => {
    it("counts a mail only once it was sent", async () => {
      await wait(200);
      m.sendMail.mockResolvedValue(false);
      await sweep();
      await sweep();
      expect(mails()).toHaveLength(2);
      expect((await get())!.billingPurgeNoticeMailedAt).toBeNull();
      m.sendMail.mockRejectedValue(new Error("smtp"));
      await sweep();
      expect((await get())!.billingPurgeNoticeMailedAt).toBeNull();
    });

    it("waits for every owner, without mailing the others again", async () => {
      id = await studio(200, 2);
      m.sendMail.mockImplementation(async ({ to }) => !to.startsWith("owner1"));
      await sweep();
      await sweep();
      expect(mails().filter((to) => to.startsWith("owner0"))).toHaveLength(1);
      expect((await get())!.billingPurgeNoticeMailedAt).toBeNull();
      m.sendMail.mockResolvedValue(true);
      await sweep();
      expect(mails().filter((to) => to.startsWith("owner0"))).toHaveLength(1);
      expect((await get())!.billingPurgeNoticeMailedAt).not.toBeNull();
    });

    it("never deletes a studio without an owner", async () => {
      id = await studio(400, 0);
      await sweep();
      expect(await get()).toMatchObject({ billingPurgeAt: null, billingPurgeNoticeMailedAt: null });
    });

    it("sends each mail once with several API instances", async () => {
      id = await studio(200, 3);
      m.sendMail.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 30));
        return true;
      });
      await Promise.all([1, 2, 3].map(() => sendSuspensionPurgeReminders()));
      await sendSuspensionPurgeReminders();
      expect(new Set(mails()).size).toBe(3);
      expect(mails()).toHaveLength(3);
      expect((await get())!.billingPurgeNoticeMailedAt).not.toBeNull();
    });
  });

  describe("studios that are left alone", () => {
    const cases: [string, () => Promise<unknown>][] = [
      ["suspended by hand", () => set({ billingSuspendedAt: null })],
      ["archived", () => set({ status: "archived" })],
      ["waiting for its own deletion", () => set({ status: "pending_deletion" })],
      ["active", () => set({ status: "active" })],
      ["free plan", () => prisma.billingSubscription.update({ where: { tenantId: id }, data: { comped: true } })],
      ["paid", () => prisma.billingSubscription.update({ where: { tenantId: id }, data: { readOnlySince: null } })],
      ["read-only started over", () => prisma.billingSubscription.update({ where: { tenantId: id }, data: { readOnlySince: ago(1) } })],
    ];
    it.each(cases)("%s: not deleted", async (_name, change) => {
      await due();
      await change();
      await sweep();
      expect(await get()).not.toBeNull();
      expect((await purgeSuspendedTenant(id)).status).toBe("skipped");
      expect(m.cancelStripe).not.toHaveBeenCalled();
    });
    it.each(cases)("%s: no reminder", async (_name, change) => {
      await wait(200);
      await change();
      await sweep();
      expect(mails()).toHaveLength(0);
    });

    it.each([
      ["no first mail", { billingPurgeNoticeMailedAt: null }],
      ["no second mail", { billingPurgeFinalMailedAt: null }],
      ["second mail 6 days ago", { billingPurgeFinalMailedAt: ago(6) }],
      ["date not reached", { billingPurgeAt: ago(-1) }],
      ["mails of an earlier suspension", { billingSuspendedAt: ago(20) }],
      ["second mail older than the first", { billingPurgeNoticeMailedAt: ago(7.5) }],
    ])("%s: not deleted", async (_name, data) => {
      await due();
      await set(data);
      expect((await purgeSuspendedTenant(id)).status).toBe("skipped");
      expect(await get()).not.toBeNull();
    });
  });

  describe("races", () => {
    beforeEach(due);

    it.each([
      ["pays", () => liftBillingRestrictions(id)],
      ["is suspended by hand", () => set({ status: "suspended", billingSuspendedAt: null })],
      ["requests its deletion", requestedDeletion],
    ])("keeps a studio that %s while the run queues the cleanup", async (_name, change) => {
      m.cleanup.mockImplementationOnce(async () => void (await change()));
      expect((await purgeSuspendedTenant(id)).status).toBe("skipped");
      expect(await get()).not.toBeNull();
    });

    it.each([
      ["a payment", (tx: typeof prisma) =>
        tx.billingSubscription.update({ where: { tenantId: id }, data: { readOnlySince: null } })],
      ["a suspension by hand", (tx: typeof prisma) =>
        tx.tenant.update({ where: { id }, data: { billingSuspendedAt: null } })],
      ["a deletion request", (tx: typeof prisma) =>
        tx.tenant.update({ where: { id }, data: { status: "pending_deletion" } })],
    ])("waits for %s that is just being written, which wins", async (_name, write) => {
      let purge: Promise<{ status: string }> | undefined;
      let finished = false;
      await prisma.$transaction(async (tx) => {
        await write(tx as typeof prisma);
        purge = purgeSuspendedTenant(id).finally(() => (finished = true));
        await new Promise((r) => setTimeout(r, 500));
        expect(finished).toBe(false);
      });
      expect((await purge!).status).toBe("skipped");
      expect(await get()).not.toBeNull();
    });

    it("deletes once with several API instances", async () => {
      const results = await Promise.all([1, 2, 3].map(() => purgeSuspendedTenant(id)));
      expect(results.filter((r) => r.status === "deleted")).toHaveLength(1);
      expect(mails()).toHaveLength(1);
    });

    it("keeps a studio that Stripe says is paying", async () => {
      m.cancelStripe.mockRejectedValue(new Error("sub_1 is active"));
      await sweep();
      expect(await get()).not.toBeNull();
    });
  });

  describe("a later suspension starts from zero", () => {
    beforeEach(due);

    it("after a payment", async () => {
      await set({ billingPurgeMailedTo: ["x"] });
      await liftBillingRestrictions(id);
      expect(await get()).toMatchObject({ status: "active", ...NOTHING });
    });

    it("after a deletion the owner cancelled", async () => {
      await requestedDeletion();
      await cancelDeletion({ tenantId: id, cancelledById: randomUUID() });
      expect(await get()).toMatchObject({ status: "active", ...NOTHING });
    });
  });
});
