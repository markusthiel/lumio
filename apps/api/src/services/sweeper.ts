/**
 * Lumio API — Periodic Sweeper
 *
 * Triggert in regelmäßigen Abständen periodische Aufgaben:
 *
 *   - cleanup_expired_exports: alle 6h. Worker-Job, räumt
 *     TenantExports mit expiresAt < now + zugehörige S3-ZIPs.
 *
 *   - cleanup_expired_zips: every 6h. Worker job, removes ZIP downloads
 *     that have expired or were invalidated (objects, parts and rows).
 *
 *   - pre-archive reminders: alle 6h. Schickt 7-Tage-Reminder-Mails
 *     an Tenants, deren archiveScheduledAt nahe ist, und benachrichtigt
 *     Super-Admins wenn das Datum erreicht ist (manueller Archive-
 *     Schritt erforderlich).
 *
 *   - storage_recalc: alle 6h. Aggregiert files+renditions pro Tenant
 *     und schreibt die Summe in BillingSubscription.storageBytesUsed.
 *     Wird für Super-Admin-Storage-View und Capacity-Planning gebraucht.
 *     Limit-Checks im Studio gehen weiter live über computeStorageBytes().
 *
 *   - stale uploads: every 6h. Removes uploads that were started but never
 *     completed and have had no activity for 7 days (row, open multipart
 *     upload and storage object), and objects left under the incoming
 *     prefix, see services/stale-uploads.ts.
 *
 *   - open print payments: every 6h. Asks Stripe about online print orders
 *     still waiting for their payment, records missed payments and expires
 *     abandoned orders, see services/print/payment-reconcile.ts.
 *
 *   - failed Stripe cancellations: every 6h, for studios that are waiting
 *     for their deletion or were archived, see tenant-deletion.ts.
 *
 * Warum hier und nicht im Worker selbst: der Worker hat keinen
 * eingebauten Scheduler (kein Celery-Beat-Container). Die API läuft
 * als langlebiger Prozess und kann das easy übernehmen. Bei
 * mehreren API-Instances feuern alle den Trigger — Cleanup-Worker
 * ist idempotent. Reminder-Mail nutzt archiveReminderMailedAt als
 * Sperre damit nicht mehrfach gemailed wird (Race ist möglich aber
 * unwahrscheinlich; im Worst-Case schickt's ein paar Sekunden später
 * eine zweite Mail).
 */
import { enqueue, Queues } from "./queue.js";
import { prisma } from "../db.js";
import { VISITOR_ACTIONS, VISITOR_LOG_DAYS } from "./audit-routes.js";
import { sendMail, tmplPreArchiveNotice} from "./mail.js";
import { logEvent } from "./audit.js";
import { writeMrrSnapshot } from "./mrr.js";
import { processBroadcast } from "./broadcast.js";
import { computeStorageBytes } from "./usage.js";
import { retrySubscriptionCancellations } from "./tenant-deletion.js";
import { sweepOpenPrintPayments } from "./print/payment-reconcile.js";
import { enqueueExpiredZipCleanup } from "./storage-cleanup.js";
import {
  cleanupIncomingLeftovers,
  cleanupStaleUploads,
  releaseRejectedUploads,
} from "./stale-uploads.js";
import { getPlan, effectiveStorageBytes } from "./plans.js";
import { tmplStorageWarning, tmplGalleryExpiring, tmplTrialReminder, tmplTrialCancelled, tmplWinback } from "./mail.js";
import { studioNotifyEnabled } from "./notifications.js";
import { sendSuperAdminDigest } from "./notifier.js";
import { checkBackupAlerts } from "./backup-alert.js";
import { logger } from "../logger.js";
import { config } from "../config.js";
import { sendPaymentFailedMails } from "./payment-failed-mail.js";
import { sendRenewalReminders } from "./renewal-reminder.js";
import { unsubscribeUrl } from "./marketing-token.js";
import {
  clearStaleArchives,
  markDueArchives,
  dropArchivedDerivatives,
  sendPurgeReminders,
  purgeDueArchives,
} from "./billing-archive.js";
import {
  purgeSuspendedStudios,
  sendSuspensionPurgeReminders,
} from "./suspension-purge.js";
import { normalizeLocale, localeTag} from "./mail-i18n.js";

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const STARTUP_DELAY_MS = 30_000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

let _interval: NodeJS.Timeout | null = null;

async function runOnce() {
  await Promise.allSettled([
    triggerExpiredExportsCleanup(),
    triggerExpiredZipCleanup(),
    sendPreArchiveReminders(),
    notifyArchiveScheduleReached(),
    // Self-Service-Tenant-Loeschung
    sendSelfDeletionReminders(),
    executeScheduledSelfDeletions(),
    // Studios waiting for their deletion must not be charged any more.
    retrySubscriptionCancellations(),
    // Tagesschnappschuss der MRR (idempotent via UNIQUE-Index auf
    // mrr_snapshots.date — mehrfache Calls am gleichen Tag schreiben
    // das gleiche Tagesdatum mit aktualisierten Werten via upsert).
    writeMrrSnapshot(),
    // Broadcast-Resume: nach Process-Crashes koennen Broadcasts in
    // 'pending' (noch nie gestartet) oder 'sending' mit stale
    // lastProgressAt haengen geblieben sein. Beide aufgreifen und neu
    // starten — processBroadcast ist idempotent durch Counter-Increment.
    resumeStuckBroadcasts(),
    // Storage-Verbrauch pro Tenant in BillingSubscription.storageBytesUsed
    // schreiben — wird für Super-Admin-Storage-View und Capacity-Planning
    // gebraucht. Studio-UI nutzt computeStorageBytes() live, also für die
    // Limit-Checks ist Drift unkritisch.
    recalculateStorageUsage(),
    // Uploads never completed: free their storage and quota.
    cleanupStaleUploads(),
    // Online print orders whose payment event is missing or never came.
    sweepOpenPrintPayments(),
    // Uploads refused at completion: the same, once their address is dead.
    releaseRejectedUploads(),
    // Objects written to an upload address after the upload was over.
    cleanupIncomingLeftovers(),
    // Galerien, die bald ablaufen → Studio-Mail (einmalig, mit Reset).
    checkExpiringGalleries(),
    // Mail-Log auf 30 Tage begrenzen.
    pruneMailLog(),
    // What visitors did in galleries: see services/audit-routes.ts.
    pruneVisitorLog(),
    // Täglicher Super-Admin-Digest (nur SaaS), idempotent via PK(date).
    runDailyDigest(),
    // Overdue or failed system backups: mail to the super admins.
    checkBackupAlerts(),
    // Billing-Archiv-Lifecycle (nur SaaS): Read-only → Archiv → Löschung.
    ...(config.BILLING_ENABLED
      ? [
          // Old flags of reactivated studios first, then the due ones.
          clearStaleArchives().then(markDueArchives),
          dropArchivedDerivatives(),
          sendPurgeReminders(),
          purgeDueArchives(),
          // Studios suspended by billing: two mails, then the deletion.
          sendSuspensionPurgeReminders().then(purgeSuspendedStudios),
          // Yearly subscriptions: a mail before the next charge.
          sendRenewalReminders(),
          // A payment failed: a mail, and another before the studio is locked.
          sendPaymentFailedMails(),
          // Marketing / Lifecycle-Mails (Trial, Winback)
          sendTrialReminders(),
          sendTrialCancelledMails(),
          sendTrialExpiredWinbacks(),
          sendChurnedWinbacks(),
        ]
      : []),
  ]);
}

async function resumeStuckBroadcasts() {
  try {
    const staleThreshold = new Date(Date.now() - 5 * 60 * 1000);
    const stuck = await prisma.broadcast.findMany({
      where: {
        OR: [
          { status: "pending" },
          {
            status: "sending",
            OR: [
              { lastProgressAt: null },
              { lastProgressAt: { lt: staleThreshold } },
            ],
          },
        ],
      },
      select: { id: true, status: true, lastProgressAt: true },
      take: 5, // pro Run nur eine kleine Charge
    });
    for (const b of stuck) {
      logger.info({ broadcastId: b.id, status: b.status }, "broadcast resume");
      setImmediate(() => {
        processBroadcast(b.id).catch((err) => {
          logger.warn({ err, broadcastId: b.id }, "broadcast resume crashed");
        });
      });
    }
  } catch (err) {
    logger.warn({ err }, "resumeStuckBroadcasts failed");
  }
}

async function triggerExpiredExportsCleanup() {
  try {
    await enqueue(Queues.CLEANUP, {
      type: "cleanup_expired_exports",
    });
    logger.info("sweeper.enqueued cleanup_expired_exports");
  } catch (err) {
    logger.warn({ err }, "sweeper.cleanup_enqueue_failed");
  }
}

async function triggerExpiredZipCleanup() {
  try {
    await enqueueExpiredZipCleanup();
    logger.info("sweeper.enqueued cleanup_expired_zips");
  } catch (err) {
    logger.warn({ err }, "sweeper.zip_cleanup_enqueue_failed");
  }
}

/**
 * Storage-Verbrauch pro Tenant neu berechnen und in
 * BillingSubscription.storageBytesUsed schreiben.
 *
 * Die canonical Wahrheit für Limit-Checks ist computeStorageBytes() live;
 * dieser Job aktualisiert nur das "gecachte" Feld für Dashboards (Super-
 * Admin-Storage-View, Capacity-Planning, Up-Selling-Reports). Drift ist
 * dort tolerierbar — der Wert ist "recent enough".
 *
 * Fehler pro Tenant werden geloggt aber nicht propagiert: ein einzelner
 * Outlier soll nicht alle anderen Tenants blockieren.
 */
async function recalculateStorageUsage() {
  try {
    const tenants = await prisma.tenant.findMany({
      where: {
        status: { not: "archived" },
        subscription: { isNot: null },
      },
      select: { id: true },
    });

    let updated = 0;
    let failed = 0;
    for (const t of tenants) {
      try {
        const breakdown = await computeStorageBytes(t.id);
        const total = breakdown.originalsBytes + breakdown.renditionsBytes;
        await prisma.billingSubscription.update({
          where: { tenantId: t.id },
          data: { storageBytesUsed: total },
        });
        updated++;
      } catch (err) {
        failed++;
        logger.warn(
          { err, tenantId: t.id },
          "sweeper.storage_recalc.tenant_failed"
        );
      }
    }
    logger.info(
      { updated, failed, total: tenants.length },
      "sweeper.storage_recalc.done"
    );
    // Direkt im Anschluss prüfen, wer nahe am Limit ist (nutzt die eben
    // geschriebenen Werte).
    await checkStorageWarnings();
  } catch (err) {
    logger.warn({ err }, "sweeper.storage_recalc.failed");
  }
}

// "Speicher fast voll"-Studio-Mail ab 90% Auslastung. Throttle über
// storageWarnedAt: nach dem Warnen frühestens nach 7 Tagen erneut; sinkt die
// Auslastung wieder unter den Schwellwert, wird der Marker genullt.
const STORAGE_WARN_REMINDER_MS = 7 * 24 * 60 * 60 * 1000;

async function checkStorageWarnings() {
  try {
    const subs = await prisma.billingSubscription.findMany({
      where: { tenant: { status: { not: "archived" } } },
      select: {
        tenantId: true,
        storageBytesUsed: true,
        storageAddonGib: true,
        storageWarnedAt: true,
        plan: { select: { slug: true } },
      },
    });

    for (const s of subs) {
      try {
        const limit = effectiveStorageBytes(
          getPlan(s.plan?.slug),
          s.storageAddonGib
        );
        if (limit <= 0n) continue;
        const used = s.storageBytesUsed;
        // used/limit >= 0.9  ⇔  used*100 >= limit*90
        const overThreshold = used * 100n >= limit * 90n;

        if (!overThreshold) {
          if (s.storageWarnedAt) {
            await prisma.billingSubscription.update({
              where: { tenantId: s.tenantId },
              data: { storageWarnedAt: null },
            });
          }
          continue;
        }

        const recentlyWarned =
          s.storageWarnedAt &&
          Date.now() - s.storageWarnedAt.getTime() < STORAGE_WARN_REMINDER_MS;
        if (recentlyWarned) continue;

        if (!(await studioNotifyEnabled(s.tenantId, "storage_warning"))) continue;

        const owner = await prisma.user.findFirst({
          where: { tenantId: s.tenantId, role: "owner", status: "active" },
          select: { email: true, locale: true },
        });
        if (!owner?.email) continue;

        const GIB = 1024n * 1024n * 1024n;
        const usedGib = Number(used / GIB);
        const limitGib = Number(limit / GIB);
        const percent = Math.min(100, Number((used * 100n) / limit));

        await sendMail({
          to: owner.email,
          ...tmplStorageWarning({
            locale: normalizeLocale(owner.locale),
            usedGib,
            limitGib,
            percent,
            billingUrl: `${config.PUBLIC_URL}/studio/billing`,
          }),
        });
        await prisma.billingSubscription.update({
          where: { tenantId: s.tenantId },
          data: { storageWarnedAt: new Date() },
        });
      } catch (err) {
        logger.warn(
          { err, tenantId: s.tenantId },
          "sweeper.storage_warn.tenant_failed"
        );
      }
    }
  } catch (err) {
    logger.warn({ err }, "sweeper.storage_warn.failed");
  }
}

/** 7-Tage-Reminder-Mails an aktive Owner schicken, deren Tenant
 *  eine Archivierung in <= 7 Tagen geplant hat und noch keine
 *  Reminder bekommen hat. */
async function sendPreArchiveReminders() {
  const reminderThreshold = new Date(Date.now() + SEVEN_DAYS_MS);
  const tenants = await prisma.tenant.findMany({
    where: {
      status: "active",
      archiveScheduledAt: {
        not: null,
        lte: reminderThreshold,
        // nur Reminder schicken solange der Stichtag in der Zukunft
        // ist. Wenn er schon vorbei ist, läuft das durch
        // notifyArchiveScheduleReached.
        gt: new Date(),
      },
      archiveReminderMailedAt: null,
    },
    include: {
      users: {
        where: { role: "owner", status: "active" },
        select: { id: true, email: true, name: true, locale: true },
      },
    },
  });

  for (const t of tenants) {
    if (!t.archiveScheduledAt) continue;
    const daysLeft = Math.ceil(
      (t.archiveScheduledAt.getTime() - Date.now()) / ONE_DAY_MS
    );
    let mailsSent = 0;
    for (const owner of t.users) {
      try {
        await sendMail({
          to: owner.email,
          ...tmplPreArchiveNotice({
            locale: normalizeLocale(owner.locale),
            displayName: owner.name,
            recipientEmail: owner.email,
            studioName: t.name,
            scheduledFor: t.archiveScheduledAt,
            daysLeft,
          }),
        });
        mailsSent++;
      } catch (err) {
        logger.warn(
          { err, ownerId: owner.id, tenantId: t.id },
          "sweeper.reminder_mail_failed"
        );
      }
    }
    if (mailsSent > 0) {
      await prisma.tenant.update({
        where: { id: t.id },
        data: { archiveReminderMailedAt: new Date() },
      });
      await logEvent({
        tenantId: t.id,
        actorType: "system",
        actorId: null,
        action: "tenant.archive_reminder_sent",
        targetType: "tenant",
        targetId: t.id,
        payload: {
          scheduledAt: t.archiveScheduledAt,
          daysLeft,
          mailsSent,
          ownersTotal: t.users.length,
        },
      });
      logger.info(
        { tenantId: t.id, mailsSent, daysLeft },
        "sweeper.reminder_sent"
      );
    }
  }
}

/** Wenn ein Tenant das Schedule-Datum erreicht hat: Audit-Log-Eintrag
 *  als "manueller Archive-Schritt erforderlich". Das Studio-UI im
 *  Super-Admin sieht den Status auch direkt am Tenant-Detail. Wir
 *  loggen einmal pro Sweeper-Run und akzeptieren dass das alle 6h
 *  passiert solange der Super-Admin nicht archiviert — das ist
 *  eher Feature (erinnert kontinuierlich) als Bug. */
async function notifyArchiveScheduleReached() {
  const tenants = await prisma.tenant.findMany({
    where: {
      status: "active",
      archiveScheduledAt: { not: null, lte: new Date() },
    },
    select: { id: true, name: true, slug: true, archiveScheduledAt: true },
  });
  for (const t of tenants) {
    await logEvent({
      tenantId: t.id,
      actorType: "system",
      actorId: null,
      action: "tenant.archive_schedule_reached",
      targetType: "tenant",
      targetId: t.id,
      payload: {
        scheduledAt: t.archiveScheduledAt,
      },
    });
    logger.info(
      { tenantId: t.id, name: t.name },
      "sweeper.archive_schedule_reached (super-admin action required)"
    );
  }
}

/** Deletes what visitors did in galleries after VISITOR_LOG_DAYS. */
export async function pruneVisitorLog() {
  try {
    const { count } = await prisma.event.deleteMany({
      where: {
        actorType: "access",
        action: { in: VISITOR_ACTIONS },
        createdAt: { lt: new Date(Date.now() - VISITOR_LOG_DAYS * 86_400_000) },
      },
    });
    if (count > 0) logger.info({ count }, "sweeper.pruned_visitor_log");
  } catch (err) {
    logger.warn({ err }, "sweeper.prune_visitor_log_failed");
  }
}

// Mail-Log nach 30 Tagen aufräumen — die Deliverability-Ansicht braucht nur
// einen rollierenden Zeitraum, die Tabelle soll nicht unbegrenzt wachsen.
async function pruneMailLog() {
  try {
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await prisma.mailLog.deleteMany({ where: { createdAt: { lt: cutoff } } });
  } catch (err) {
    logger.warn({ err }, "sweeper.mail_log_prune.failed");
  }
}

// Galerien, die in <= 7 Tagen ablaufen, einmalig melden (Throttle über
// gallery.expiryWarnedAt; Reset, sobald expiresAt wieder außerhalb des
// Fensters liegt oder entfernt wurde — dann kann später erneut gewarnt werden).
const GALLERY_EXPIRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

async function checkExpiringGalleries() {
  try {
    const now = new Date();
    const soon = new Date(Date.now() + GALLERY_EXPIRY_WINDOW_MS);

    // Reset: Marker löschen, wenn die Galerie nicht mehr im Fenster ist.
    await prisma.gallery.updateMany({
      where: {
        expiryWarnedAt: { not: null },
        OR: [{ expiresAt: null }, { expiresAt: { gt: soon } }],
      },
      data: { expiryWarnedAt: null },
    });

    const galleries = await prisma.gallery.findMany({
      where: {
        expiresAt: { gt: now, lte: soon },
        expiryWarnedAt: null,
        tenant: { status: "active" },
      },
      select: {
        id: true,
        title: true,
        tenantId: true,
        expiresAt: true,
        owner: { select: { email: true, locale: true } },
      },
      take: 200,
    });

    for (const g of galleries) {
      try {
        // Marker setzen (auch wenn Gate aus / kein Owner) — verhindert
        // erneutes Einsammeln bis zum Reset.
        await prisma.gallery.update({
          where: { id: g.id },
          data: { expiryWarnedAt: new Date() },
        });
        if (!g.owner?.email) continue;
        if (!(await studioNotifyEnabled(g.tenantId, "gallery_expiring"))) continue;
        if (!g.expiresAt) continue;

        const daysLeft = Math.max(
          1,
          Math.ceil((g.expiresAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000))
        );
        const ownerLocale = normalizeLocale(g.owner.locale);
        await sendMail({
          to: g.owner.email,
          ...tmplGalleryExpiring({
            locale: ownerLocale,
            galleryTitle: g.title,
            daysLeft,
            // Datum in der Sprache des Empfaengers rendern, nicht fest de-DE:
            // sonst traegt eine englische Mail ein deutsches Datum.
            expiresAtLabel: g.expiresAt.toLocaleDateString(
              localeTag(ownerLocale)
            ),
            galleryUrl: `${config.PUBLIC_URL}/studio/${g.id}`,
          }),
        });
      } catch (err) {
        logger.warn(
          { err, galleryId: g.id },
          "sweeper.gallery_expiry.gallery_failed"
        );
      }
    }
  } catch (err) {
    logger.warn({ err }, "sweeper.gallery_expiry.failed");
  }
}

// Täglicher Super-Admin-Digest. Idempotent über den PK(date)-Claim: der
// erste Sweep des Tages, der den Insert schafft, sendet; alle weiteren am
// selben Tag schlagen wegen Primary-Key-Konflikt fehl und überspringen.
// Nur in SaaS-Mode (BILLING_ENABLED) — ohne Billing kein sinnvoller Digest.
async function runDailyDigest() {
  if (!config.BILLING_ENABLED) return;
  try {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    try {
      await prisma.superAdminDigestLog.create({ data: { date: today } });
    } catch {
      return; // heute bereits gesendet
    }
    await sendSuperAdminDigest();
  } catch (err) {
    logger.warn({ err }, "sweeper.daily_digest.failed");
  }
}

export function startPeriodicSweeper() {
  if (_interval) return;
  // Erster Run mit kurzer Verzögerung — damit der API-Boot nicht
  // sofort von Queue-Calls überschwemmt wird falls Redis langsam ist.
  setTimeout(() => {
    void runOnce();
  }, STARTUP_DELAY_MS);
  // Danach alle 6 Stunden.
  _interval = setInterval(() => {
    void runOnce();
  }, SIX_HOURS_MS);
  logger.info(
    { intervalMs: SIX_HOURS_MS, startupDelayMs: STARTUP_DELAY_MS },
    "sweeper.started"
  );
}

export function stopPeriodicSweeper() {
  if (_interval) {
    clearInterval(_interval);
    _interval = null;
  }
}

// ---------------------------------------------------------------------------
// Self-Service Tenant-Loeschung — Sweeper-Tasks
// ---------------------------------------------------------------------------

/**
 * 7-Tage-Reminder vor dem Hard-Delete. Sucht Tenants mit
 * selfDeletionScheduledFor <= now+7d und ohne bisherigen Reminder,
 * schickt eine "letzte Chance"-Mail. Sperre via selfDeletionReminderMailedAt.
 */
async function sendSelfDeletionReminders() {
  const sevenDaysFromNow = new Date(Date.now() + SEVEN_DAYS_MS);
  const tenants = await prisma.tenant.findMany({
    where: {
      status: "pending_deletion",
      selfDeletionScheduledFor: {
        not: null,
        lte: sevenDaysFromNow,
        gt: new Date(), // noch nicht faellig (= noch in Karenz)
      },
      selfDeletionReminderMailedAt: null,
    },
    select: {
      id: true,
      name: true,
      selfDeletionScheduledFor: true,
      users: {
        where: { role: "owner" },
        select: { email: true, name: true, locale: true },
      },
    },
  });

  // Lazy-Import um Circular Deps zu vermeiden — sweeper -> mail -> sweeper
  const { tmplDeletionReminder } = await import("./mail.js");
  const { config } = await import("../config.js");

  for (const t of tenants) {
    try {
      const cancelUrl = `${config.PUBLIC_URL}/studio/settings/account`;
      for (const owner of t.users) {
        const tpl = tmplDeletionReminder({
          locale: normalizeLocale(owner.locale),
          displayName: owner.name,
          studioName: t.name,
          scheduledFor: t.selfDeletionScheduledFor!,
          cancelUrl,
        });
        await sendMail({ to: owner.email, ...tpl });
      }
      await prisma.tenant.update({
        where: { id: t.id },
        data: { selfDeletionReminderMailedAt: new Date() },
      });
      logger.info(
        { tenantId: t.id, mailedCount: t.users.length },
        "sweeper.self_deletion_reminder_sent"
      );
    } catch (err) {
      logger.warn({ err, tenantId: t.id }, "sweeper.self_deletion_reminder_failed");
    }
  }
}

/**
 * Hard-Delete-Phase. Sucht Tenants mit faelligem selfDeletionScheduledFor
 * und executet die Loeschung. Sequenziell (nicht parallel) damit
 * S3-API-Limits nicht ueberlaufen — bei vielen pending Tenants kann
 * das eine Weile dauern, ist aber OK.
 */
async function executeScheduledSelfDeletions() {
  const due = await prisma.tenant.findMany({
    where: {
      status: "pending_deletion",
      selfDeletionScheduledFor: {
        not: null,
        lte: new Date(),
      },
    },
    select: { id: true, name: true },
  });

  if (due.length === 0) return;
  logger.info({ count: due.length }, "sweeper.executing_self_deletions");

  const { executeHardDeletion } = await import("./tenant-deletion.js");

  for (const t of due) {
    try {
      const result = await executeHardDeletion(t.id);
      logger.info(
        { tenantId: t.id, studioName: t.name, ...result },
        "sweeper.self_deletion_executed"
      );
    } catch (err) {
      // Single tenant scheitert → die anderen weitermachen
      logger.error(
        { err, tenantId: t.id, studioName: t.name },
        "sweeper.self_deletion_failed"
      );
    }
  }
}

// =============================================================================
// Marketing / Lifecycle-Mails
// =============================================================================

/**
 * Liest den globalen Kill-Switch aus system_config.
 * Gibt true zurück wenn Marketing-Mails erlaubt sind.
 * Fehler → fail-safe false (lieber keine Mail als Fehler-Spam).
 */
async function marketingGlobalEnabled(): Promise<boolean> {
  try {
    const row = await prisma.systemConfig.findUnique({
      where: { key: "marketing_emails_enabled" },
    });
    // kein Row = noch nicht gesetzt → default true
    return row ? row.value === "true" : true;
  } catch (err) {
    logger.warn({ err }, "sweeper.marketing.global_check_failed");
    return false;
  }
}

/**
 * Trial-Reminder — 3 Tage vor Ablauf.
 * Bedingung: status=trialing, trialEndsAt in [now, now+3d],
 *            cancelAtPeriodEnd=false, kein Lock.
 */
async function sendTrialReminders() {
  if (!(await marketingGlobalEnabled())) return;
  try {
    const in3d = new Date(Date.now() + 3 * ONE_DAY_MS);
    const subs = await prisma.billingSubscription.findMany({
      where: {
        status: "trialing",
        cancelAtPeriodEnd: false,
        // Nur Trials ohne gebuchten Plan (kein Stripe-Abo hinterlegt).
        // Wer Checkout durchlaufen hat und eine Karte hinterlegt hat,
        // bekommt nach Trial-Ende automatisch eine Rechnung von Stripe —
        // ein Reminder wäre störend und irreführend.
        stripeSubscriptionId: null,
        trialEndsAt: { not: null, gt: new Date(), lte: in3d },
        trialReminder3dMailedAt: null,
        marketingEmailsEnabled: true,
        comped: false,
      },
      select: {
        tenantId: true,
        trialEndsAt: true,
        plan: { select: { name: true } },
        tenant: {
          select: {
            name: true,
            users: {
              where: { role: "owner", status: "active" },
              select: { email: true, name: true, locale: true },
            },
          },
        },
      },
    });

    for (const sub of subs) {
      if (!sub.trialEndsAt) continue;
      const owner = sub.tenant.users[0];
      if (!owner) continue;
      try {
        const unsub = unsubscribeUrl(sub.tenantId, config.PUBLIC_URL);
        await sendMail({
          to: owner.email,
          ...tmplTrialReminder({
            locale: normalizeLocale(owner.locale),
            displayName: owner.name,
            studioName: sub.tenant.name,
            studioUrl: config.PUBLIC_URL,
            planName: sub.plan.name,
            trialEndsAt: sub.trialEndsAt,
            unsubscribeUrl: unsub,
          }),
        });
        await prisma.billingSubscription.update({
          where: { tenantId: sub.tenantId },
          data: { trialReminder3dMailedAt: new Date() },
        });
        logger.info({ tenantId: sub.tenantId }, "sweeper.trial_reminder.sent");
      } catch (err) {
        logger.warn({ err, tenantId: sub.tenantId }, "sweeper.trial_reminder.tenant_failed");
      }
    }
  } catch (err) {
    logger.warn({ err }, "sweeper.trial_reminder.failed");
  }
}

/**
 * Trial läuft noch, aber Abo schon gecancelt.
 * Bedingung: status=trialing, cancelAtPeriodEnd=true, kein Lock.
 * Einmalige neugierige Mail — kein Follow-up.
 */
async function sendTrialCancelledMails() {
  if (!(await marketingGlobalEnabled())) return;
  try {
    const subs = await prisma.billingSubscription.findMany({
      where: {
        status: "trialing",
        cancelAtPeriodEnd: true,
        trialEndsAt: { not: null, gt: new Date() },
        trialCancelledMailedAt: null,
        marketingEmailsEnabled: true,
        comped: false,
      },
      select: {
        tenantId: true,
        trialEndsAt: true,
        tenant: {
          select: {
            name: true,
            users: {
              where: { role: "owner", status: "active" },
              select: { email: true, name: true, locale: true },
            },
          },
        },
      },
    });

    for (const sub of subs) {
      if (!sub.trialEndsAt) continue;
      const owner = sub.tenant.users[0];
      if (!owner) continue;
      try {
        const unsub = unsubscribeUrl(sub.tenantId, config.PUBLIC_URL);
        await sendMail({
          to: owner.email,
          ...tmplTrialCancelled({
            locale: normalizeLocale(owner.locale),
            displayName: owner.name,
            studioName: sub.tenant.name,
            studioUrl: config.PUBLIC_URL,
            trialEndsAt: sub.trialEndsAt,
            unsubscribeUrl: unsub,
          }),
        });
        await prisma.billingSubscription.update({
          where: { tenantId: sub.tenantId },
          data: { trialCancelledMailedAt: new Date() },
        });
        logger.info({ tenantId: sub.tenantId }, "sweeper.trial_cancelled.sent");
      } catch (err) {
        logger.warn({ err, tenantId: sub.tenantId }, "sweeper.trial_cancelled.tenant_failed");
      }
    }
  } catch (err) {
    logger.warn({ err }, "sweeper.trial_cancelled.failed");
  }
}

/**
 * Trial abgelaufen ohne Upgrade (Winback).
 * Bedingung: status=trial_expired, trialEndsAt vor max. 7 Tagen,
 *            kein Lock. Nur 1x pro Tenant.
 */
async function sendTrialExpiredWinbacks() {
  if (!(await marketingGlobalEnabled())) return;
  try {
    const sevenDaysAgo = new Date(Date.now() - 7 * ONE_DAY_MS);
    const subs = await prisma.billingSubscription.findMany({
      where: {
        status: "trial_expired",
        trialEndsAt: { not: null, gte: sevenDaysAgo },
        trialExpiredMailedAt: null,
        // Mutual Exclusion: nie zwei Abschieds-Mails pro Account.
        trialCancelledMailedAt: null,
        winbackMailedAt: null,
        marketingEmailsEnabled: true,
        comped: false,
      },
      select: {
        tenantId: true,
        tenant: {
          select: {
            name: true,
            users: {
              where: { role: "owner", status: "active" },
              select: { email: true, name: true, locale: true },
            },
          },
        },
      },
    });

    for (const sub of subs) {
      const owner = sub.tenant.users[0];
      if (!owner) continue;
      try {
        const unsub = unsubscribeUrl(sub.tenantId, config.PUBLIC_URL);
        await sendMail({
          to: owner.email,
          ...tmplWinback({
            locale: normalizeLocale(owner.locale),
            displayName: owner.name,
            studioName: sub.tenant.name,
            studioUrl: config.PUBLIC_URL,
            reason: "trial_expired",
            unsubscribeUrl: unsub,
          }),
        });
        await prisma.billingSubscription.update({
          where: { tenantId: sub.tenantId },
          data: { trialExpiredMailedAt: new Date() },
        });
        logger.info({ tenantId: sub.tenantId }, "sweeper.trial_expired_winback.sent");
      } catch (err) {
        logger.warn({ err, tenantId: sub.tenantId }, "sweeper.trial_expired_winback.tenant_failed");
      }
    }
  } catch (err) {
    logger.warn({ err }, "sweeper.trial_expired_winback.failed");
  }
}

/**
 * Zahlender Kunde hat gekündigt (Winback).
 * Bedingung: status=canceled ODER inactive (nach bezahltem Abo),
 *            stripeSubscriptionId vorhanden (= war mal zahlend),
 *            cancelAtPeriodEnd war true, kein Lock.
 * Timing: 1–2 Tage nach Ablauf des letzten bezahlten Zeitraums.
 */
async function sendChurnedWinbacks() {
  if (!(await marketingGlobalEnabled())) return;
  try {
    const twoDaysAgo = new Date(Date.now() - 2 * ONE_DAY_MS);
    const subs = await prisma.billingSubscription.findMany({
      where: {
        status: { in: ["canceled", "inactive"] },
        stripeSubscriptionId: { not: null },
        // A studio that is being deleted is not asked to come back.
        tenant: { is: { status: { not: "pending_deletion" } } },
        // currentPeriodEnd liegt in den letzten 2 Tagen = frisch abgelaufen
        currentPeriodEnd: { not: null, gte: twoDaysAgo, lte: new Date() },
        winbackMailedAt: null,
        // Mutual Exclusion: nie zwei Abschieds-Mails pro Account.
        // trialCancelledMailedAt filtert Trial-Kündiger raus — die haben nie
        // gezahlt (Trial hat zwar eine stripeSubscriptionId, aber der Churn-
        // Winback ist ausschliesslich fuer echte Ex-Zahler gedacht). Ohne
        // diesen Guard bekam ein Trial-Abbrecher BEIDE Mails (Bug).
        trialCancelledMailedAt: null,
        trialExpiredMailedAt: null,
        marketingEmailsEnabled: true,
        comped: false,
      },
      select: {
        tenantId: true,
        tenant: {
          select: {
            name: true,
            users: {
              where: { role: "owner", status: "active" },
              select: { email: true, name: true, locale: true },
            },
          },
        },
      },
    });

    for (const sub of subs) {
      const owner = sub.tenant.users[0];
      if (!owner) continue;
      try {
        const unsub = unsubscribeUrl(sub.tenantId, config.PUBLIC_URL);
        await sendMail({
          to: owner.email,
          ...tmplWinback({
            locale: normalizeLocale(owner.locale),
            displayName: owner.name,
            studioName: sub.tenant.name,
            studioUrl: config.PUBLIC_URL,
            reason: "cancelled",
            unsubscribeUrl: unsub,
          }),
        });
        await prisma.billingSubscription.update({
          where: { tenantId: sub.tenantId },
          data: { winbackMailedAt: new Date() },
        });
        logger.info({ tenantId: sub.tenantId }, "sweeper.churn_winback.sent");
      } catch (err) {
        logger.warn({ err, tenantId: sub.tenantId }, "sweeper.churn_winback.tenant_failed");
      }
    }
  } catch (err) {
    logger.warn({ err }, "sweeper.churn_winback.failed");
  }
}
