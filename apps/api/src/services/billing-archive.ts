/**
 * Lumio API — Billing-Archiv-Lifecycle (nur SaaS)
 *
 * Übergang für gekündigte/unbezahlte Studios, damit sie nicht unbegrenzt
 * im Read-only liegen (Kosten + DSGVO-Speicherbegrenzung):
 *
 *   1) Abo endet  → readOnlySince wird gesetzt (anderswo, Stripe/Usage).
 *   2) markDueArchives(): readOnlySince älter als BILLING_ARCHIVE_AFTER_DAYS
 *      → archivedSince setzen, purgeScheduledFor = readOnlySince + N Monate,
 *        Galerien gehen offline (Gate prüft archivedSince), Hinweis-Mail.
 *   3) dropArchivedDerivatives(): für archivierte Studios die Renditions
 *      (Vorschauen/Thumbs/Web) batchweise aus dem Bucket löschen — Originale
 *      bleiben. Resumable über mehrere Sweeper-Ticks (Rows werden gelöscht).
 *   4) sendPurgeReminders(): ~30 Tage vor purgeScheduledFor eine Erinnerung.
 *   5) purgeDueArchives(): purgeScheduledFor erreicht → endgültige Löschung.
 *
 * Steps 4 and 5 only concern studios that are still active. Normally the
 * billing run suspends a studio after 30 days in read-only; from then on
 * suspension-purge.ts has its own dates and mails.
 *
 * Reaktivierung (neues Abo) → liftBillingRestrictions(): Flags leeren und
 * Renditions neu erzeugen (Worker, über die normale Verarbeitungs-Pipeline).
 * clearStaleArchives() catches up on flags an older version left behind.
 */
import type { Prisma } from "@prisma/client";

import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { config } from "../config.js";
import { tenantPublicOrigin } from "./tenant.js";
import { deleteObject } from "./storage.js";
import { withTimeout } from "./storage-cleanup.js";
import { enqueue, Queues } from "./queue.js";
import {
  sendMail,
  tmplBillingArchived,
  tmplBillingPurgeReminder,
} from "./mail.js";
import { logEvent } from "./audit.js";
import { normalizeLocale } from "./mail-i18n.js";
import { NO_BILLING_SUSPENSION, SUSPENDED_PURGE_AFTER_DAYS } from "./suspension-purge.js";

const DAY_MS = 86_400_000;
const REMINDER_LEAD_DAYS = 30;
// Pro Tick begrenzen, damit ein Sweeper-Lauf nicht zu lange blockiert.
const MAX_SUBS_PER_TICK = 25;
// Renditions pro Tenant und Tick — verteilt große Studios über mehrere Ticks.
const RENDITION_DROP_BATCH = 1000;
// Renditions per transaction, see dropRenditionChunk.
const RENDITION_DROP_CHUNK = 100;
const RENDITION_DROP_TX_MS = 60_000;
// The Redis client waits for ever while Redis is down.
const REGEN_ENQUEUE_TIMEOUT_MS = 5_000;

// The billing run (enforce_limits in the worker) suspends a studio after this
// time in read-only.
const SUSPEND_AFTER_DAYS = 30;
// See deadlinesAfterDeletionCancel.
const RECLAIM_GRACE_DAYS = 7;

const NO_ARCHIVE = {
  archivedSince: null,
  purgeScheduledFor: null,
  purgeDateAnnounced: false,
  archiveNoticeMailedAt: null,
  purgeReminderMailedAt: null,
  reclaimGraceAt: null,
};

/**
 * The archive belongs to the current read-only phase. A studio that was
 * reactivated and still has its old archive flags is not archived.
 */
function currentlyArchived() {
  return {
    archivedSince: {
      not: null,
      gte: prisma.billingSubscription.fields.readOnlySince,
    },
    readOnlySince: { not: null },
  } satisfies Prisma.BillingSubscriptionWhereInput;
}

function addMonths(d: Date, months: number): Date {
  const r = new Date(d);
  r.setMonth(r.getMonth() + months);
  return r;
}

/** Studios read-only since before this moment are due for the archive. */
function archiveThreshold(): Date {
  return new Date(Date.now() - config.BILLING_ARCHIVE_AFTER_DAYS * DAY_MS);
}

/** Link to the billing page for the mails. On the studio's own host, because
 *  the owner signs in there; that works for a suspended studio too. */
async function reactivateUrl(tenant: {
  slug: string;
  customDomain: string | null;
}): Promise<string> {
  return `${await tenantPublicOrigin(tenant)}/studio/billing`;
}

/**
 * Stufe 2 — Read-only → Archiv. Setzt archivedSince + purgeScheduledFor und
 * benachrichtigt die Owner. Galerien sind ab jetzt offline (Gate in der
 * Customer-Galerie-Route prüft archivedSince).
 */
export async function markDueArchives(): Promise<void> {
  const subs = await prisma.billingSubscription.findMany({
    where: {
      archivedSince: null,
      readOnlySince: { not: null, lte: archiveThreshold() },
      tenant: { status: "active" },
    },
    select: {
      tenantId: true,
      readOnlySince: true,
      tenant: {
        select: {
          name: true,
          slug: true,
          customDomain: true,
          users: {
            where: { role: "owner" },
            select: { email: true, name: true, locale: true },
          },
        },
      },
    },
    take: MAX_SUBS_PER_TICK,
  });

  for (const s of subs) {
    try {
      const now = new Date();
      // The studio is about to be suspended, and then deleted 90 days later
      // (suspension-purge.ts): that is the date the owners are told. The
      // stored one is only for a studio that is never suspended, and never
      // earlier, so nobody gets two different dates.
      const suspendAt = Math.max(
        s.readOnlySince!.getTime() + SUSPEND_AFTER_DAYS * DAY_MS,
        now.getTime()
      );
      const deletionDate = new Date(suspendAt + SUSPENDED_PURGE_AFTER_DAYS * DAY_MS);
      const afterMonths = addMonths(s.readOnlySince!, config.BILLING_PURGE_AFTER_MONTHS);
      const purgeAt = afterMonths > deletionDate ? afterMonths : deletionDate;
      // Conditional: a studio that paid since the list was read stays online.
      const { count } = await prisma.billingSubscription.updateMany({
        where: {
          tenantId: s.tenantId,
          readOnlySince: s.readOnlySince,
          archivedSince: null,
          tenant: { status: "active" },
        },
        data: {
          archivedSince: now,
          purgeScheduledFor: purgeAt,
          purgeDateAnnounced: false,
          archiveNoticeMailedAt: now,
        },
      });
      if (count === 0) continue;
      for (const o of s.tenant.users) {
        const tpl = tmplBillingArchived({
          locale: normalizeLocale(o.locale),
          displayName: o.name,
          studioName: s.tenant.name,
          purgeDate: deletionDate,
          reactivateUrl: await reactivateUrl(s.tenant),
        });
        await sendMail({ to: o.email, ...tpl });
      }
      await logEvent({
        tenantId: s.tenantId,
        actorType: "system",
        actorId: "sweeper",
        action: "tenant.billing_archived",
        targetType: "tenant",
        targetId: s.tenantId,
        payload: {
          deletionDate: deletionDate.toISOString(),
          purgeScheduledFor: purgeAt.toISOString(),
        },
      });
      logger.info(
        { tenantId: s.tenantId, purgeAt },
        "billing-archive: tenant archived"
      );
    } catch (err) {
      logger.warn({ err, tenantId: s.tenantId }, "billing-archive: mark failed");
    }
  }
}

/**
 * Stufe 3 — Renditions archivierter Studios batchweise aus S3 entfernen.
 * Originale (File.storageKey) bleiben. Läuft jeden Tick weiter, bis für das
 * Studio keine Renditions mehr existieren.
 */
export async function dropArchivedDerivatives(): Promise<void> {
  const subs = await prisma.billingSubscription.findMany({
    where: currentlyArchived(),
    select: { tenantId: true },
    take: MAX_SUBS_PER_TICK,
  });

  for (const s of subs) {
    try {
      let dropped = 0;
      while (dropped < RENDITION_DROP_BATCH) {
        const n = await dropRenditionChunk(s.tenantId);
        dropped += n;
        if (n < RENDITION_DROP_CHUNK) break;
      }
      if (dropped > 0) {
        logger.info(
          { tenantId: s.tenantId, dropped },
          "billing-archive: dropped rendition batch"
        );
      }
    } catch (err) {
      logger.warn(
        { err, tenantId: s.tenantId },
        "billing-archive: drop derivatives failed"
      );
    }
  }
}

/**
 * Drops up to RENDITION_DROP_CHUNK renditions while holding the lock on the
 * subscription row. A reactivation waits for that lock, so it either comes
 * first and nothing is dropped, or it starts rebuilding the previews after
 * this chunk is gone, and no fresh preview is deleted. Returns the number of
 * dropped renditions, 0 if the studio is no longer archived.
 */
async function dropRenditionChunk(tenantId: string): Promise<number> {
  return prisma.$transaction(
    async (tx) => {
      const archived = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM "billing_subscriptions"
        WHERE "tenantId" = ${tenantId}::uuid
          AND "readOnlySince" IS NOT NULL
          AND "archivedSince" >= "readOnlySince"
        FOR UPDATE`;
      if (archived.length === 0) return 0;

      const rends = await tx.rendition.findMany({
        where: { file: { gallery: { tenantId } } },
        select: { id: true, storageKey: true },
        take: RENDITION_DROP_CHUNK,
      });
      // Well before the transaction (and with it the lock) times out.
      const stopAt = Date.now() + RENDITION_DROP_TX_MS / 2;
      const dropped: string[] = [];
      for (const r of rends) {
        if (Date.now() > stopAt) break;
        try {
          await deleteObject(r.storageKey);
        } catch (err) {
          logger.warn(
            { err, key: r.storageKey, tenantId },
            "billing-archive: rendition s3 delete failed (continuing)"
          );
        }
        dropped.push(r.id);
      }
      await tx.rendition.deleteMany({ where: { id: { in: dropped } } });
      return dropped.length;
    },
    { timeout: RENDITION_DROP_TX_MS, maxWait: 10_000 }
  );
}

/** Stufe 4 — Erinnerung ~30 Tage vor der endgültigen Löschung. */
export async function sendPurgeReminders(): Promise<void> {
  const now = new Date();
  const horizon = new Date(now.getTime() + REMINDER_LEAD_DAYS * DAY_MS);
  const subs = await prisma.billingSubscription.findMany({
    where: {
      ...currentlyArchived(),
      purgeReminderMailedAt: null,
      purgeScheduledFor: { not: null, lte: horizon, gt: now },
      tenant: { status: "active" },
    },
    select: {
      tenantId: true,
      purgeScheduledFor: true,
      tenant: {
        select: {
          name: true,
          slug: true,
          customDomain: true,
          users: {
            where: { role: "owner" },
            select: { email: true, name: true, locale: true },
          },
        },
      },
    },
    take: MAX_SUBS_PER_TICK,
  });

  for (const s of subs) {
    try {
      for (const o of s.tenant.users) {
        const tpl = tmplBillingPurgeReminder({
          locale: normalizeLocale(o.locale),
          displayName: o.name,
          studioName: s.tenant.name,
          purgeDate: s.purgeScheduledFor!,
          reactivateUrl: await reactivateUrl(s.tenant),
        });
        await sendMail({ to: o.email, ...tpl });
      }
      await prisma.billingSubscription.update({
        where: { tenantId: s.tenantId },
        data: { purgeReminderMailedAt: new Date() },
      });
      logger.info(
        { tenantId: s.tenantId },
        "billing-archive: purge reminder sent"
      );
    } catch (err) {
      logger.warn(
        { err, tenantId: s.tenantId },
        "billing-archive: purge reminder failed"
      );
    }
  }
}

/** Stufe 5 — fällige Archive endgültig löschen. */
export async function purgeDueArchives(): Promise<void> {
  const due = await prisma.billingSubscription.findMany({
    where: {
      // Same condition as purgeArchivedTenant's delete: a subscription
      // that is active again (readOnlySince cleared) is never purged, and
      // the archive must belong to the current read-only phase (a studio
      // reactivated by an older version may keep its old archive flags; after
      // a new lapse the old purge date must not apply).
      ...currentlyArchived(),
      purgeScheduledFor: { not: null, lte: new Date() },
      tenant: { status: "active" },
    },
    select: { tenantId: true },
    take: MAX_SUBS_PER_TICK,
  });
  if (due.length === 0) return;

  const { purgeArchivedTenant } = await import("./tenant-deletion.js");
  for (const s of due) {
    try {
      const r = await purgeArchivedTenant(s.tenantId);
      logger.info({ tenantId: s.tenantId, ...r }, "billing-archive: purge executed");
    } catch (err) {
      logger.warn({ err, tenantId: s.tenantId }, "billing-archive: purge failed");
    }
  }
}

/**
 * Archive flags left over from an earlier read-only phase: clear them and
 * have the renditions made again. Otherwise the studio would keep missing its
 * previews, and could not be archived again after a new lapse. Runs before
 * the other steps.
 *
 * Every API process runs this. The conditional update lets one of them win
 * per studio, so the files are queued once. A studio that lapsed again and is
 * due for the archive gets no renditions, they would be deleted right away.
 */
export async function clearStaleArchives(): Promise<void> {
  const stale = {
    archivedSince: { not: null },
    OR: [
      { readOnlySince: null },
      { archivedSince: { lt: prisma.billingSubscription.fields.readOnlySince } },
    ],
  } satisfies Prisma.BillingSubscriptionWhereInput;
  const subs = await prisma.billingSubscription.findMany({
    where: stale,
    select: { tenantId: true, readOnlySince: true, archivedSince: true },
    take: MAX_SUBS_PER_TICK,
  });
  for (const s of subs) {
    try {
      const { count } = await prisma.billingSubscription.updateMany({
        where: { tenantId: s.tenantId, ...stale },
        data: {
          archivedSince: null,
          purgeScheduledFor: null,
          purgeDateAnnounced: false,
          archiveNoticeMailedAt: null,
          purgeReminderMailedAt: null,
        },
      });
      const dueAgain = s.readOnlySince !== null && s.readOnlySince <= archiveThreshold();
      if (count === 1 && !dueAgain) {
        await restoreAfterArchive(s.tenantId).catch(async (err) => {
          // Queue down: put the flag back, so the next run tries again.
          await prisma.billingSubscription.updateMany({
            where: { tenantId: s.tenantId, archivedSince: null },
            data: { archivedSince: s.archivedSince },
          });
          throw err;
        });
      }
    } catch (err) {
      logger.warn(
        { err, tenantId: s.tenantId },
        "billing-archive: clearing old archive flags failed"
      );
    }
  }
}

/**
 * The studio has an active plan again: undoes everything billing did to it
 * while it had none, and nothing else. Lifts read-only, a suspension by the
 * billing run (never one by a super admin) and the archive, puts the
 * galleries back online that billing had archived (never those the studio
 * archived itself) and rebuilds dropped previews. No-op for a studio without
 * restrictions.
 *
 * Used by the API for plans it activates itself; Stripe events are handled
 * by _reactivate in the worker's tasks/billing.py with the same rules.
 */
export async function liftBillingRestrictions(tenantId: string): Promise<void> {
  // Subscription first: the same lock order as the billing run and the purge.
  // Without readOnlySince nothing drops previews or purges any more.
  await prisma.$transaction([
    prisma.billingSubscription.updateMany({
      where: { tenantId },
      data: { readOnlySince: null, reclaimGraceAt: null },
    }),
    prisma.tenant.updateMany({
      where: { id: tenantId, status: "suspended", billingSuspendedAt: { not: null } },
      data: { status: "active", ...NO_BILLING_SUSPENSION },
    }),
    prisma.tenant.updateMany({
      where: {
        id: tenantId,
        status: "active",
        stripeCancelFailedAt: { not: null },
        // The error of a refund that is still owed stays.
        OR: [{ deletionRefundState: null }, { deletionRefundState: { not: "pending" } }],
      },
      data: { stripeCancelFailedAt: null, stripeCancelError: null },
    }),
    prisma.gallery.updateMany({
      where: { tenantId, status: "archived", billingArchivedAt: { not: null } },
      data: { status: "live", billingArchivedAt: null },
    }),
  ]);
  const sub = await prisma.billingSubscription.findUnique({
    where: { tenantId },
    select: { archivedSince: true },
  });
  if (!sub?.archivedSince) return;

  // The flag goes last: if the queue fails or the process dies, the billing
  // run (enforce_limits) finds a paying studio with the flag and repeats this.
  try {
    await restoreAfterArchive(tenantId);
  } catch (err) {
    logger.error(
      { err, tenantId },
      "billing-archive: regeneration not queued, the billing run will repeat it"
    );
    return;
  }
  await prisma.billingSubscription.updateMany({
    where: { tenantId, readOnlySince: null },
    data: NO_ARCHIVE,
  });
}

/** Renditions again, and a log entry. Throws when the queue is down. */
async function restoreAfterArchive(tenantId: string): Promise<void> {
  const queued = await enqueueRegeneration(tenantId);
  await logEvent({
    tenantId,
    actorType: "system",
    actorId: "billing",
    action: "tenant.reactivated_from_archive",
    targetType: "tenant",
    targetId: tenantId,
    payload: { filesQueued: queued },
  });
  logger.info(
    { tenantId, filesQueued: queued },
    "billing-archive: reactivated, regeneration enqueued"
  );
}

/**
 * A super admin lifts the suspension of a studio without a paid
 * subscription. It stays read-only, but the periods until suspension, archive
 * and purge start over; with the old date they would hit again within
 * minutes, before the owner could pick a plan. An owner who cancels a
 * deletion gets less, see deadlinesAfterDeletionCancel.
 *
 * Call this BEFORE the tenant is set to active, so no sweep sees an active
 * tenant with the old date. No-op for studios that are not read-only. Throws
 * when the previews cannot be queued; the studio then stays suspended.
 */
export async function restartReadOnlyPhase(tenantId: string): Promise<void> {
  const now = new Date();
  const { count } = await prisma.billingSubscription.updateMany({
    where: { tenantId, readOnlySince: { not: null } },
    data: { readOnlySince: now, reclaimGraceAt: null },
  });
  if (count === 0) return;
  const sub = await prisma.billingSubscription.findUnique({
    where: { tenantId },
    select: { archivedSince: true },
  });
  if (!sub?.archivedSince) return;
  // The archive had deleted the previews of galleries that are online again.
  // Its flag is older than readOnlySince now, so nothing acts on it, and it
  // goes last: if the queue fails, the caller can simply repeat this.
  await enqueueRegeneration(tenantId);
  await prisma.billingSubscription.updateMany({
    where: { tenantId, readOnlySince: { not: null } },
    data: NO_ARCHIVE,
  });
}

interface Deadlines {
  readOnlySince: Date | null;
  archivedSince: Date | null;
  purgeScheduledFor: Date | null;
  reclaimGraceAt: Date | null;
}

/**
 * The dates of a read-only studio whose owner cancels the deletion. They
 * stood still while the deletion was pending, so they move by that time and
 * no more: a full restart would let an unpaid studio stay online for ever by
 * requesting and cancelling.
 *
 * If less than a week is left until the suspension (after which the owner
 * cannot sign in to pay) or the purge, the studio gets that week, but only
 * once until it pays (reclaimGraceAt). Returns the fields to change.
 */
export function deadlinesAfterDeletionCancel(
  sub: Deadlines,
  requestedAt: Date | null,
  now: Date
): Partial<Deadlines> {
  if (!sub.readOnlySince) return {};
  const pausedFrom = Math.max(
    requestedAt?.getTime() ?? now.getTime(),
    sub.readOnlySince.getTime()
  );
  const paused = Math.max(0, now.getTime() - pausedFrom);
  const later = (d: Date, min = 0) => new Date(Math.max(d.getTime() + paused, min));

  const latestStart = now.getTime() - (SUSPEND_AFTER_DAYS - RECLAIM_GRACE_DAYS) * DAY_MS;
  const earliestPurge = now.getTime() + RECLAIM_GRACE_DAYS * DAY_MS;
  const grace =
    !sub.reclaimGraceAt &&
    (later(sub.readOnlySince).getTime() < latestStart ||
      (sub.purgeScheduledFor !== null &&
        later(sub.purgeScheduledFor).getTime() < earliestPurge));

  const readOnlySince = later(sub.readOnlySince, grace ? latestStart : 0);
  return {
    readOnlySince,
    // Never before readOnlySince: the archive stays part of this phase.
    ...(sub.archivedSince && {
      archivedSince: later(sub.archivedSince, grace ? readOnlySince.getTime() : 0),
    }),
    ...(sub.purgeScheduledFor && {
      purgeScheduledFor: later(sub.purgeScheduledFor, grace ? earliestPurge : 0),
    }),
    ...(grace && { reclaimGraceAt: now }),
  };
}

/**
 * Stellt die Renditions eines Studios wieder her, indem pro File ein
 * Verarbeitungs-Job über die BACKFILL-Queue eingereiht wird (blockiert keine
 * Live-Uploads). Originale liegen noch im Bucket — der Worker erzeugt
 * Thumbs/Vorschauen/Web daraus neu. Auch versteckte Files: ihre Renditions
 * wurden ebenfalls gelöscht. Der Worker lässt sie versteckt.
 *
 * Throws when the queue does not take a job, so the caller keeps the archive
 * flag and everything is queued again later.
 */
async function enqueueRegeneration(tenantId: string): Promise<number> {
  const files = await prisma.file.findMany({
    where: { gallery: { tenantId }, status: { in: ["ready", "failed", "hidden"] } },
    select: { id: true, kind: true, galleryId: true },
  });
  let n = 0;
  for (const f of files) {
    const isRaw = f.kind === "raw";
    const isVideo = f.kind === "video";
    const isPdf = f.kind === "pdf";
    await withTimeout(
      enqueue(Queues.BACKFILL, {
        type: isVideo
          ? "process_video"
          : isRaw
          ? "process_raw"
          : isPdf
          ? "process_pdf"
          : "process_file",
        fileId: f.id,
        tenantId,
        galleryId: f.galleryId,
      }),
      REGEN_ENQUEUE_TIMEOUT_MS
    );
    n++;
  }
  return n;
}
