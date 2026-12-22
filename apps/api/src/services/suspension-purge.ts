/**
 * Lumio API — final deletion of studios suspended by billing (SaaS only).
 *
 * After 30 days in read-only the billing run (enforce_limits in the worker)
 * suspends a studio and sets billingSuspendedAt. 90 days later it is deleted
 * for good, after two mails to every owner:
 *
 *   day 60  first mail, names the date (billingPurgeAt)
 *   day 83  second mail, a week before that date
 *   day 90  purgeSuspendedTenant
 *
 * The date depends on the mails, not the other way round: it is never less
 * than 30 days after the first and 7 days after the second one. If they are
 * late (server down, SMTP broken, an owner who cannot be reached), the
 * deletion moves back. A studio without an owner is never deleted. A later
 * date that an older version told the owners is kept (purgeDateAnnounced),
 * and the mails are timed to it.
 *
 * Suspensions by a super admin have no billingSuspendedAt and are never
 * touched, nor are archived studios and free plans. All fields belong to the
 * current suspension: they are reset when it ends, and times from before
 * billingSuspendedAt do not count.
 */
import type { Prisma } from "@prisma/client";

import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { logEvent } from "./audit.js";
import { normalizeLocale } from "./mail-i18n.js";
import { sendMail, tmplSuspensionPurge } from "./mail.js";
import { withTimeout } from "./storage-cleanup.js";
import { tenantPublicOrigin } from "./tenant.js";

const DAY_MS = 86_400_000;
export const SUSPENDED_PURGE_AFTER_DAYS = 90;
const NOTICE_LEAD_DAYS = 30;
const FINAL_LEAD_DAYS = 7;
const MAIL_TIMEOUT_MS = 30_000;

/** For every write that ends a suspension by billing. */
export const NO_BILLING_SUSPENSION = {
  billingSuspendedAt: null,
  billingPurgeAt: null,
  billingPurgeNoticeMailedAt: null,
  billingPurgeFinalMailedAt: null,
  billingPurgeMailedTo: [] as string[],
};

type Reminder = "notice" | "final";

const addDays = (d: Date, days: number) => new Date(d.getTime() + days * DAY_MS);
const later = (a: Date, b: Date) => (a > b ? a : b);

/** Studios that are to be deleted at some point; with a limit only those
 *  whose owners were not told a later date by an older version. */
function suspendedByBilling(limit?: Date) {
  return {
    status: "suspended",
    subscription: {
      is: {
        comped: false,
        readOnlySince: { not: null },
        ...(limit && {
          OR: [
            { purgeDateAnnounced: false },
            { purgeScheduledFor: null },
            { purgeScheduledFor: { lte: limit } },
          ],
        }),
      },
    },
  } satisfies Prisma.TenantWhereInput;
}

interface Announced {
  readOnlySince: Date | null;
  purgeScheduledFor: Date | null;
  purgeDateAnnounced: boolean;
}

/** 90 days after the suspension, or the later date the owners were told. */
function earliestPurge(suspendedAt: Date, sub: Announced): Date {
  const date = addDays(suspendedAt, SUSPENDED_PURGE_AFTER_DAYS);
  return sub.purgeDateAnnounced && sub.purgeScheduledFor
    ? later(date, sub.purgeScheduledFor)
    : date;
}

/** Read-only started over after the suspension: a super admin is lifting it,
 *  or tried to and it failed halfway. Such a studio is not deleted. */
function beingLifted(suspendedAt: Date, sub: Announced): boolean {
  return sub.readOnlySince !== null && sub.readOnlySince > suspendedAt;
}

function reminderDue(kind: Reminder, now: Date): Prisma.TenantWhereInput {
  const f = prisma.tenant.fields;
  if (kind === "notice") {
    return {
      ...suspendedByBilling(addDays(now, NOTICE_LEAD_DAYS)),
      billingSuspendedAt: { lte: addDays(now, NOTICE_LEAD_DAYS - SUSPENDED_PURGE_AFTER_DAYS) },
      OR: [
        { billingPurgeNoticeMailedAt: null },
        { billingPurgeNoticeMailedAt: { lt: f.billingSuspendedAt } },
      ],
    };
  }
  return {
    ...suspendedByBilling(),
    billingPurgeNoticeMailedAt: { gte: f.billingSuspendedAt },
    billingPurgeAt: { lte: addDays(now, FINAL_LEAD_DAYS) },
    OR: [
      { billingPurgeFinalMailedAt: null },
      { billingPurgeFinalMailedAt: { lt: f.billingPurgeNoticeMailedAt } },
    ],
  };
}

/** Both mails sent, the second one a week ago, and the date reached. */
export function suspensionPurgeDue(now: Date): Prisma.TenantWhereInput {
  const f = prisma.tenant.fields;
  return {
    ...suspendedByBilling(now),
    billingSuspendedAt: { lte: addDays(now, -SUSPENDED_PURGE_AFTER_DAYS) },
    billingPurgeNoticeMailedAt: { gte: f.billingSuspendedAt },
    billingPurgeFinalMailedAt: {
      gte: f.billingPurgeNoticeMailedAt,
      lte: addDays(now, -FINAL_LEAD_DAYS),
    },
    billingPurgeAt: { lte: now },
  };
}

/** The date for the super admin; null if the studio is not to be deleted. */
export function plannedPurgeDate(
  tenant: {
    status: string;
    billingSuspendedAt: Date | null;
    billingPurgeAt: Date | null;
    billingPurgeNoticeMailedAt: Date | null;
  },
  sub: (Announced & { comped: boolean }) | null
): Date | null {
  const since = tenant.billingSuspendedAt;
  if (tenant.status !== "suspended" || !since || !sub?.readOnlySince || sub.comped) return null;
  if (beingLifted(since, sub)) return null;
  const told = tenant.billingPurgeNoticeMailedAt;
  return told && told >= since && tenant.billingPurgeAt
    ? tenant.billingPurgeAt
    : earliestPurge(since, sub);
}

/** The date a reminder sent now names. */
function dateToTell(
  kind: Reminder,
  t: {
    billingSuspendedAt: Date | null;
    billingPurgeAt: Date | null;
    subscription: Announced | null;
  },
  now: Date
): Date {
  return kind === "notice"
    ? later(earliestPurge(t.billingSuspendedAt!, t.subscription!), addDays(now, NOTICE_LEAD_DAYS))
    : later(t.billingPurgeAt!, addDays(now, FINAL_LEAD_DAYS));
}

/** Entry in billingPurgeMailedTo; an earlier suspension has another key. */
function mailKey(kind: Reminder, suspendedAt: Date, userId: string): string {
  return `${kind}:${suspendedAt.getTime()}:${userId}`;
}

const REMINDER_SELECT = {
  name: true,
  slug: true,
  customDomain: true,
  billingSuspendedAt: true,
  billingPurgeAt: true,
  billingPurgeMailedTo: true,
  users: {
    where: { role: "owner" },
    select: { id: true, email: true, name: true, locale: true },
  },
  subscription: {
    select: { readOnlySince: true, purgeScheduledFor: true, purgeDateAnnounced: true },
  },
} satisfies Prisma.TenantSelect;

/** The studio, if this reminder is (still) due for it. */
async function findDue(tx: Prisma.TransactionClient, tenantId: string, kind: Reminder, now: Date) {
  const t = await tx.tenant.findFirst({
    where: { AND: [{ id: tenantId }, reminderDue(kind, now)] },
    select: REMINDER_SELECT,
  });
  return t && !beingLifted(t.billingSuspendedAt!, t.subscription!) ? t : null;
}

/**
 * One mail to one owner. Every API instance runs this: the lock per studio is
 * held while the mail is sent, and who got it is stored under the same lock.
 * It is an advisory lock, so a payment never waits for the mail server.
 */
async function remindOwner(tenantId: string, kind: Reminder, userId: string): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      const [lock] = await tx.$queryRaw<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtext(${`billing-purge-mail:${tenantId}`})) AS locked`;
      if (!lock.locked) return;

      const now = new Date();
      const t = await findDue(tx, tenantId, kind, now);
      const owner = t?.users.find((u) => u.id === userId);
      if (!t || !owner) return;
      const key = mailKey(kind, t.billingSuspendedAt!, userId);
      if (t.billingPurgeMailedTo.includes(key)) return;

      const tpl = tmplSuspensionPurge({
        locale: normalizeLocale(owner.locale),
        displayName: owner.name,
        studioName: t.name,
        purgeDate: dateToTell(kind, t, now),
        billingUrl: `${await tenantPublicOrigin(t)}/studio/billing`,
        final: kind === "final",
      });
      // false: not sent. The next run tries again.
      if (!(await withTimeout(sendMail({ to: owner.email, ...tpl }), MAIL_TIMEOUT_MS))) return;
      await tx.tenant.updateMany({
        where: { id: tenantId, billingSuspendedAt: t.billingSuspendedAt },
        data: { billingPurgeMailedTo: { push: key } },
      });
    },
    { timeout: 2 * MAIL_TIMEOUT_MS, maxWait: 10_000 }
  );
}

/** Stores the reminder as sent and fixes the date, once every owner has it. */
async function completeReminder(tenantId: string, kind: Reminder): Promise<void> {
  const now = new Date();
  const t = await findDue(prisma, tenantId, kind, now);
  if (!t) return;
  const missing = t.users.filter(
    (u) => !t.billingPurgeMailedTo.includes(mailKey(kind, t.billingSuspendedAt!, u.id))
  );
  if (t.users.length === 0 || missing.length > 0) {
    logger.warn(
      { tenantId, kind, owners: t.users.length, missing: missing.length },
      "suspension-purge: not every owner was reached, the deletion waits"
    );
    return;
  }
  const purgeAt = dateToTell(kind, t, now);
  const { count } = await prisma.tenant.updateMany({
    where: {
      AND: [
        { id: tenantId, billingSuspendedAt: t.billingSuspendedAt },
        reminderDue(kind, now),
      ],
    },
    data: {
      billingPurgeAt: purgeAt,
      ...(kind === "notice"
        ? { billingPurgeNoticeMailedAt: now }
        : { billingPurgeFinalMailedAt: now }),
    },
  });
  if (count === 0) return;
  await logEvent({
    tenantId,
    actorType: "system",
    actorId: "sweeper",
    action: "tenant.billing_purge_announced",
    targetType: "tenant",
    targetId: tenantId,
    payload: { reminder: kind, purgeAt: purgeAt.toISOString(), owners: t.users.length },
  });
  logger.info({ tenantId, kind, purgeAt }, "suspension-purge: owners informed");
}

/** Studios left between suspended and active, which are never deleted. */
async function warnHalfLifted(): Promise<void> {
  const suspended = await prisma.tenant.findMany({
    where: { ...suspendedByBilling(), billingSuspendedAt: { not: null } },
    select: { id: true, billingSuspendedAt: true, subscription: REMINDER_SELECT.subscription },
  });
  for (const t of suspended) {
    if (beingLifted(t.billingSuspendedAt!, t.subscription!)) {
      logger.warn(
        { tenantId: t.id },
        "suspension-purge: reactivation not finished, the studio is not deleted; reactivate or suspend it again"
      );
    }
  }
}

export async function sendSuspensionPurgeReminders(): Promise<void> {
  await warnHalfLifted();
  for (const kind of ["notice", "final"] as const) {
    const due = await prisma.tenant.findMany({
      where: reminderDue(kind, new Date()),
      select: { id: true, users: { where: { role: "owner" }, select: { id: true } } },
    });
    for (const t of due) {
      for (const u of t.users) {
        await remindOwner(t.id, kind, u.id).catch((err) =>
          logger.warn({ err, tenantId: t.id, kind }, "suspension-purge: reminder failed")
        );
      }
      await completeReminder(t.id, kind).catch((err) =>
        logger.warn({ err, tenantId: t.id, kind }, "suspension-purge: reminder not stored")
      );
    }
  }
}

export async function purgeSuspendedStudios(): Promise<void> {
  const due = await prisma.tenant.findMany({
    where: suspensionPurgeDue(new Date()),
    select: { id: true },
  });
  if (due.length === 0) return;

  const { purgeSuspendedTenant } = await import("./tenant-deletion.js");
  for (const t of due) {
    try {
      const r = await purgeSuspendedTenant(t.id);
      logger.info({ tenantId: t.id, ...r }, "suspension-purge: purge executed");
    } catch (err) {
      logger.warn({ err, tenantId: t.id }, "suspension-purge: purge failed");
    }
  }
}
