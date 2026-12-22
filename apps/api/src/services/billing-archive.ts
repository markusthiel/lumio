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
 * Reaktivierung (neues Abo) → clearArchiveOnReactivation(): Flags leeren und
 * Renditions neu erzeugen (Worker, über die normale Verarbeitungs-Pipeline).
 * The worker's Stripe sync only clears readOnlySince; clearStaleArchives()
 * catches up on the rest in the next sweeper run.
 */
import type { Prisma } from "@prisma/client";

import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { config } from "../config.js";
import { deleteObject } from "./storage.js";
import { enqueue, Queues } from "./queue.js";
import {
  sendMail,
  tmplBillingArchived,
  tmplBillingPurgeReminder,
} from "./mail.js";
import { logEvent } from "./audit.js";
import { normalizeLocale } from "./mail-i18n.js";

const DAY_MS = 86_400_000;
const REMINDER_LEAD_DAYS = 30;
// Pro Tick begrenzen, damit ein Sweeper-Lauf nicht zu lange blockiert.
const MAX_SUBS_PER_TICK = 25;
// Renditions pro Tenant und Tick — verteilt große Studios über mehrere Ticks.
const RENDITION_DROP_BATCH = 1000;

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

// The billing run (enforce_limits in the worker) suspends a studio after this
// time in read-only.
const SUSPEND_AFTER_DAYS = 30;
// See deadlinesAfterDeletionCancel.
const RECLAIM_GRACE_DAYS = 7;

const NO_ARCHIVE = {
  archivedSince: null,
  purgeScheduledFor: null,
  archiveNoticeMailedAt: null,
  purgeReminderMailedAt: null,
  reclaimGraceAt: null,
};

function addMonths(d: Date, months: number): Date {
  const r = new Date(d);
  r.setMonth(r.getMonth() + months);
  return r;
}

/** Studios read-only since before this moment are due for the archive. */
function archiveThreshold(): Date {
  return new Date(Date.now() - config.BILLING_ARCHIVE_AFTER_DAYS * DAY_MS);
}

/** Studio-Reaktivierungs-Link für die Mails. */
function reactivateUrl(): string {
  return `${config.PUBLIC_URL}/studio/settings/account`;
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
      const purgeAt = addMonths(
        s.readOnlySince!,
        config.BILLING_PURGE_AFTER_MONTHS
      );
      await prisma.billingSubscription.update({
        where: { tenantId: s.tenantId },
        data: {
          archivedSince: now,
          purgeScheduledFor: purgeAt,
          archiveNoticeMailedAt: now,
        },
      });
      for (const o of s.tenant.users) {
        const tpl = tmplBillingArchived({
          locale: normalizeLocale(o.locale),
          displayName: o.name,
          studioName: s.tenant.name,
          purgeDate: purgeAt,
          reactivateUrl: reactivateUrl(),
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
        payload: { purgeScheduledFor: purgeAt.toISOString() },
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
      const rends = await prisma.rendition.findMany({
        where: { file: { gallery: { tenantId: s.tenantId } } },
        select: { id: true, storageKey: true },
        take: RENDITION_DROP_BATCH,
      });
      if (rends.length === 0) continue;

      for (const r of rends) {
        try {
          await deleteObject(r.storageKey);
        } catch (err) {
          logger.warn(
            { err, key: r.storageKey, tenantId: s.tenantId },
            "billing-archive: rendition s3 delete failed (continuing)"
          );
        }
      }
      await prisma.rendition.deleteMany({
        where: { id: { in: rends.map((r) => r.id) } },
      });
      logger.info(
        { tenantId: s.tenantId, dropped: rends.length },
        "billing-archive: dropped rendition batch"
      );
    } catch (err) {
      logger.warn(
        { err, tenantId: s.tenantId },
        "billing-archive: drop derivatives failed"
      );
    }
  }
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
          reactivateUrl: reactivateUrl(),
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
      // reactivated through Stripe keeps its old archive flags; after a new
      // lapse the old purge date must not apply).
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
    select: { tenantId: true, readOnlySince: true },
    take: MAX_SUBS_PER_TICK,
  });
  for (const s of subs) {
    try {
      const { count } = await prisma.billingSubscription.updateMany({
        where: { tenantId: s.tenantId, ...stale },
        data: {
          archivedSince: null,
          purgeScheduledFor: null,
          archiveNoticeMailedAt: null,
          purgeReminderMailedAt: null,
        },
      });
      const dueAgain = s.readOnlySince !== null && s.readOnlySince <= archiveThreshold();
      if (count === 1 && !dueAgain) await restoreAfterArchive(s.tenantId);
    } catch (err) {
      logger.warn(
        { err, tenantId: s.tenantId },
        "billing-archive: clearing old archive flags failed"
      );
    }
  }
}

/**
 * Reaktivierung: wird beim Recovery (neues/aktives Abo) aufgerufen. Wenn das
 * Studio archiviert war, Flags leeren und die Renditions neu erzeugen. No-op,
 * wenn nie archiviert wurde.
 */
export async function clearArchiveOnReactivation(
  tenantId: string
): Promise<void> {
  const sub = await prisma.billingSubscription.findUnique({
    where: { tenantId },
    select: { archivedSince: true },
  });
  if (!sub?.archivedSince) return;

  await prisma.billingSubscription.update({
    where: { tenantId },
    data: NO_ARCHIVE,
  });

  await restoreAfterArchive(tenantId);
}

/** After the archive flags are cleared: renditions again, and a log entry. */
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
 * tenant with the old date. No-op for studios that are not read-only.
 */
export async function restartReadOnlyPhase(tenantId: string): Promise<void> {
  const sub = await prisma.billingSubscription.findUnique({
    where: { tenantId },
    select: { archivedSince: true },
  });
  const { count } = await prisma.billingSubscription.updateMany({
    where: { tenantId, readOnlySince: { not: null } },
    data: { readOnlySince: new Date(), ...NO_ARCHIVE },
  });
  // The archive had deleted the previews of galleries that are online again.
  if (count > 0 && sub?.archivedSince) await enqueueRegeneration(tenantId);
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
    try {
      await enqueue(Queues.BACKFILL, {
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
      });
      n++;
    } catch (err) {
      logger.warn(
        { err, fileId: f.id, tenantId },
        "billing-archive: regen enqueue failed"
      );
    }
  }
  return n;
}
