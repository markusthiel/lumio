/**
 * Lumio API — Self-Service Tenant Deletion
 *
 * GDPR Art. 17: an owner can delete their studio themselves.
 *
 * Three phases:
 *
 * 1) requestDeletion(): immediate measures
 *    - set status='pending_deletion' + timestamps + scheduledFor=now+60d
 *    - cancel the Stripe subscription right away (no further billing)
 *    - within 14 days after the checkout, refund the last payment, which
 *      ends the paid period (early-deletion-refund.ts)
 *    - audit log + mail to the owners
 *    - all public content goes offline IMMEDIATELY: galleries, share
 *      links, upload links, proofing, print shop. The gate is
 *      isTenantPubliclyVisible() (status='active' only). Keeping data for
 *      the undo window and continuing to publish it are two different
 *      things; after an Art. 17 request only the former is justifiable.
 *    - studio login stays possible (so the owner can cancel the
 *      deletion), but read-only (read-only plugin)
 *
 * 2) cancelDeletion(): the user changes their mind during the grace period
 *    - status='active', timestamps cleared
 *    - a studio that became read-only in the meantime stays read-only, but
 *      the periods until suspension, archive and purge start over
 *    - the Stripe subscription may have to be started AGAIN (manually by
 *      the user via the billing portal); reactivating the old one is NOT
 *      attempted, that quickly gets messy in Stripe
 *    - audit log + mail to the owners
 *
 * 3) executeHardDeletion(): triggered by the sweeper once scheduledFor<=now
 *    - Removal of the whole storage prefix t/<tenantId>/ is queued for
 *      the worker (cleanup_tenant) BEFORE the DB cascade. Without it ZIP
 *      caches, exports, HLS segments and gallery/brand/appearance/page
 *      assets — full copies of originals among them — would survive.
 *      The worker deletes nothing while the tenant row exists. Every
 *      File/Rendition key and the watermark live under that prefix, so
 *      no object is deleted here directly.
 *    - All Stripe subscriptions are cancelled BEFORE the DB cascade. While
 *      that fails, nothing is deleted.
 *    - DB: deleting the tenant row removes all dependent records via the
 *      FK cascade (User, Gallery, File, Branding, Subscription, ...); the
 *      delete only matches while the tenant is still pending and due
 *    - the Stripe customer is NOT deleted (audit trail), only logged
 *    - final confirmation mail to the owner addresses (read before the
 *      cascade, sent right after it) and an audit event at super-admin
 *      level
 *
 * Idempotency: all three functions are idempotent. requestDeletion on a
 * tenant that is already pending_deletion is a no-op (returns the current
 * state), cancelDeletion on an active tenant is a no-op, and
 * executeHardDeletion checks that the tenant still exists before deleting.
 *
 * Races: the deletion runs check the tenant's state and delete it only
 * after some awaits (queueing the storage cleanup can take seconds). The
 * delete itself is therefore conditional on the checked state
 * (deleteMany with that state in the where clause), so the database
 * decides atomically: a cancel or reactivation that commits first wins,
 * the run reports "skipped" and sends no mail and writes no "executed"
 * audit event. Nothing irreversible happens before that delete: the
 * queued cleanup_tenant job deletes nothing while the tenant row exists.
 * The same holds for two sweepers (two API instances) running the same
 * deletion: only one delete matches. cancelDeletion likewise only writes
 * while the tenant is still pending_deletion.
 *
 * Failure: if the storage cleanup cannot be queued (or the enqueue times
 * out), the Stripe subscription cannot be cancelled or a refund that is
 * owed cannot be made, executeHardDeletion
 * and the two purges for non-payment throw before anything is deleted or mailed. The
 * tenant stays due, so the next sweeper tick retries (the same way any other
 * failed run is retried). The worker task is idempotent, so queueing it on
 * every attempt is safe.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { logEvent } from "./audit.js";
import { deadlinesAfterDeletionCancel } from "./billing-archive.js";
import { endRefundedPeriod, refundEarlyDeletion } from "./early-deletion-refund.js";
import { cancelSubscriptionImmediately } from "./stripe-service.js";
import { NO_BILLING_SUSPENSION, suspensionPurgeDue } from "./suspension-purge.js";
import {
  enqueueTenantStorageCleanup,
  tenantStoragePrefix,
} from "./storage-cleanup.js";
import { sendMail } from "./mail.js";
import {
  tmplDeletionRequested,
  tmplDeletionCancelled,
  tmplDeletionExecuted,
} from "./mail.js";
import { config } from "../config.js";
import { isTenantOperational } from "./tenant.js";
import { normalizeLocale } from "./mail-i18n.js";

/** Grace period between request and hard delete, in days.
 *  Given by the GDPR FAQ on the marketing page: if it changes here, update
 *  it there too. */
export const SELF_DELETION_GRACE_DAYS = 60;

/**
 * Request the deletion. Immediate effects: status change, Stripe cancel,
 * mail. The data itself is kept until scheduledFor.
 */
export async function requestDeletion(opts: {
  tenantId: string;
  requestedById: string;
  ipAddress?: string;
}): Promise<{
  status: "scheduled" | "already_pending";
  scheduledFor: Date;
}> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: opts.tenantId },
    select: {
      id: true,
      name: true,
      status: true,
      selfDeletionScheduledFor: true,
      deletionRefundState: true,
    },
  });
  if (!tenant) {
    throw new Error(`tenant ${opts.tenantId} not found`);
  }

  // Idempotent: already pending → just return the current state.
  if (tenant.status === "pending_deletion" && tenant.selfDeletionScheduledFor) {
    return {
      status: "already_pending",
      scheduledFor: tenant.selfDeletionScheduledFor,
    };
  }

  const now = new Date();
  const scheduledFor = new Date(
    now.getTime() + SELF_DELETION_GRACE_DAYS * 24 * 60 * 60 * 1000
  );

  // Never for a suspended or archived studio, also not if it was suspended a
  // moment ago: cancelling the deletion would set it to active, which must
  // take a payment or a super admin.
  const { count } = isTenantOperational(tenant.status)
    ? await prisma.tenant.updateMany({
        where: { id: opts.tenantId, status: tenant.status },
        data: {
          status: "pending_deletion",
          selfDeletionRequestedAt: now,
          selfDeletionRequestedById: opts.requestedById,
          selfDeletionScheduledFor: scheduledFor,
          selfDeletionReminderMailedAt: null, // falls vorher mal gesetzt
          // A new request is looked at again. Money still owed for an
          // earlier one stays owed.
          ...(tenant.deletionRefundState !== "pending" && { deletionRefundState: null }),
        },
      })
    : { count: 0 };
  if (count === 0) throw new Error(`tenant ${opts.tenantId} is not active`);

  // Cancel the Stripe subscription right away: the user must not be
  // charged during the grace period.
  const stripeResult = await cancelSubscriptionImmediately(opts.tenantId).catch(
    (err) => {
      // Defensive: a failed Stripe cancel must NOT kill the deletion
      // request. The error is stored for the super admin, and
      // retrySubscriptionCancellations tries again.
      logger.warn(
        { err, tenantId: opts.tenantId },
        "stripe cancel failed during self-deletion request"
      );
      return { canceled: false, reason: "error" as const };
    }
  );

  await logEvent({
    tenantId: opts.tenantId,
    actorType: "user",
    actorId: opts.requestedById,
    action: "tenant.self_deletion_requested",
    targetType: "tenant",
    targetId: opts.tenantId,
    payload: {
      scheduledFor: scheduledFor.toISOString(),
      stripeCancel: stripeResult,
    },
    ipAddress: opts.ipAddress,
  });

  // Confirmation mail to every owner of the tenant (there can be several).
  void notifyAllOwners(opts.tenantId, "requested", {
    studioName: tenant.name,
    scheduledFor,
  });

  // Only for a subscription that is over. Otherwise the retry does both.
  if (stripeResult.reason !== "error") {
    await refundEarlyDeletion(opts.tenantId).catch((err) => {
      logger.warn({ err, tenantId: opts.tenantId }, "refund failed during self-deletion request");
    });
  }

  return { status: "scheduled", scheduledFor };
}

/**
 * Cancel the deletion (reactivation). Resets all self-deletion fields and
 * sets the status to active. The Stripe subscription is NOT reactivated
 * automatically: the user has to pick a plan and card again in the studio
 * billing.
 */
export async function cancelDeletion(opts: {
  tenantId: string;
  cancelledById: string;
  /** "user" = the owner cancelled it themselves (default).
   *  "super_admin" = cloud admin/support cancelled it manually, e.g.
   *  because the owner could not sign in. */
  actorType?: "user" | "super_admin";
  ipAddress?: string;
}): Promise<{ status: "reactivated" | "not_pending" }> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: opts.tenantId },
    select: { id: true, name: true, status: true },
  });
  if (!tenant) {
    throw new Error(`tenant ${opts.tenantId} not found`);
  }

  if (tenant.status !== "pending_deletion") {
    return { status: "not_pending" };
  }

  const reactivated = await prisma.$transaction(async (tx) => {
    // Subscription first: the same lock order as the billing run and the
    // purge. Parallel cancels wait here, so the dates move only once.
    await tx.$queryRaw`SELECT 1 FROM "billing_subscriptions" WHERE "tenantId" = ${opts.tenantId}::uuid FOR UPDATE`;
    const pending = await tx.tenant.findFirst({
      where: { id: opts.tenantId, status: "pending_deletion" },
      select: { selfDeletionRequestedAt: true, refundedSubscriptionIds: true },
    });
    // Conditional write: if the hard deletion (or a parallel cancel) got
    // there first, nothing matches and the cancel must not claim success.
    const { count } = await tx.tenant.updateMany({
      where: { id: opts.tenantId, status: "pending_deletion" },
      data: {
        status: "active",
        selfDeletionRequestedAt: null,
        selfDeletionRequestedById: null,
        selfDeletionScheduledFor: null,
        selfDeletionReminderMailedAt: null,
        // Nothing has to be cancelled for a studio that stays.
        stripeCancelFailedAt: null,
        stripeCancelError: null,
        // Active again: a later suspension by billing starts from zero.
        ...NO_BILLING_SUSPENSION,
      },
    });
    if (!pending || count === 0) return false;
    // Refunded: the paid period is over, also if the refund is still on its
    // way. The studio is read-only until a new plan is bought.
    const refunded = await endRefundedPeriod(tx, opts.tenantId, pending.refundedSubscriptionIds);

    const sub = await tx.billingSubscription.findUnique({
      where: { tenantId: opts.tenantId },
      select: {
        readOnlySince: true,
        archivedSince: true,
        purgeScheduledFor: true,
        reclaimGraceAt: true,
      },
    });
    if (sub?.readOnlySince) {
      await tx.billingSubscription.updateMany({
        where: { tenantId: opts.tenantId },
        data: deadlinesAfterDeletionCancel(sub, pending.selfDeletionRequestedAt, new Date()),
      });
    }
    return { refunded };
  });
  if (!reactivated) {
    return { status: "not_pending" };
  }

  await logEvent({
    tenantId: opts.tenantId,
    actorType: opts.actorType ?? "user",
    actorId: opts.cancelledById,
    action:
      opts.actorType === "super_admin"
        ? "super.tenant.deletion_cancelled"
        : "tenant.self_deletion_cancelled",
    targetType: "tenant",
    targetId: opts.tenantId,
    payload: {},
    ipAddress: opts.ipAddress,
  });

  void notifyAllOwners(opts.tenantId, "cancelled", {
    studioName: tenant.name,
    refunded: reactivated.refunded,
  });

  return { status: "reactivated" };
}

/**
 * Makes sure studios waiting for their deletion are not charged: repeats
 * cancellations that failed at request time, and cancels subscriptions from
 * a checkout that was still open then. Archived studios are included while
 * their cancellation has failed. Refunds of early deletions that are still
 * open are made here too, also for studios that were taken back. Run by the
 * periodic sweeper.
 */
export async function retrySubscriptionCancellations(): Promise<void> {
  if (!config.STRIPE_SECRET_KEY) return;
  // An error from a deletion that was given up: the studio stays and pays.
  await prisma.tenant.updateMany({
    where: {
      status: "active",
      stripeCancelFailedAt: { not: null },
      ...NO_OPEN_REFUND,
      subscription: {
        is: { readOnlySince: null, status: { in: ["active", "trialing"] } },
      },
    },
    data: { stripeCancelFailedAt: null, stripeCancelError: null },
  });
  const tenants = await prisma.tenant.findMany({
    where: {
      OR: [
        { status: "pending_deletion" },
        { status: "archived", stripeCancelFailedAt: { not: null } },
        { deletionRefundState: "pending" },
      ],
    },
    select: { id: true, status: true, stripeCancelFailedAt: true },
  });
  for (const t of tenants) {
    try {
      // The owner may have taken the studio back since the list was read.
      const current = await prisma.tenant.findFirst({
        where: { id: t.id, status: t.status },
        select: { id: true },
      });
      if (!current) continue;
      // A studio that was taken back only waits for its refund.
      const ends = t.status === "pending_deletion" || t.status === "archived";
      const canceled = ends && (await cancelSubscriptionImmediately(t.id)).canceled;
      if (canceled) {
        logger.info({ tenantId: t.id }, "tenant-deletion: subscription cancelled on retry");
      }
      await refundEarlyDeletion(t.id, {
        recheck: canceled,
        failedSince: t.stripeCancelFailedAt,
      });
    } catch (err) {
      logger.error({ err, tenantId: t.id }, "tenant-deletion: stripe cancel or refund failed again");
    }
  }
}

/** No refund under way, for example in the retry that runs at the same time:
 *  without the row nobody would finish it. NULL needs its own condition. */
export const NO_OPEN_REFUND = {
  OR: [{ deletionRefundState: null }, { deletionRefundState: { not: "pending" } }],
} satisfies Prisma.TenantWhereInput;

/**
 * Hard-delete phase. Do NOT call from routes directly, only from the
 * sweeper once scheduledFor is reached.
 *
 * The order matters (see deleteTenantCompletely):
 *   1. read the mail recipients (before the DB delete)
 *   2. queue the storage prefix cleanup — throws on failure, nothing deleted
 *   3. cancel every Stripe subscription, and make the refund of an early
 *      deletion if it is still open — throws on failure, nothing deleted
 *   4. DB delete (cascade through the FKs), only while the tenant is still
 *      pending_deletion and due; otherwise (cancelled in between) the run
 *      stops here and reports "skipped"
 *   5. queue the prefix cleanup again (best effort, for late writes)
 *   6. audit event "tenant.self_deletion_executed", mail to the owners
 *
 * No object is deleted here: the worker removes t/<tenantId>/, which
 * holds every File/Rendition key and the watermark, once the tenant row
 * is gone. If the cascade fails the tenant lives on with all its files.
 */
export async function executeHardDeletion(tenantId: string): Promise<{
  status: "deleted" | "skipped";
  reason?: string;
}> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: {
      id: true,
      name: true,
      status: true,
      selfDeletionScheduledFor: true,
      stripeCustomerId: true,
      stripeCancelFailedAt: true,
      users: {
        where: { role: "owner" },
        select: { email: true, name: true, locale: true },
      },
    },
  });

  if (!tenant) {
    return { status: "skipped", reason: "not_found" };
  }
  if (tenant.status !== "pending_deletion") {
    return {
      status: "skipped",
      reason: `unexpected_status:${tenant.status}`,
    };
  }
  if (
    !tenant.selfDeletionScheduledFor ||
    tenant.selfDeletionScheduledFor > new Date()
  ) {
    return {
      status: "skipped",
      reason: "not_yet_scheduled",
    };
  }

  logger.info(
    { tenantId, studioName: tenant.name },
    "hard-delete: starting self-deletion execution"
  );

  // Same state as checked above, evaluated by the database at delete
  // time: a cancel (status active) or a new request (scheduledFor in the
  // future) that committed in the meantime makes this match nothing.
  const stillDue: Prisma.TenantWhereInput = {
    id: tenantId,
    status: "pending_deletion",
    selfDeletionScheduledFor: { lte: new Date() },
  };
  const outcome = await deleteTenantCompletely({
    tenant,
    logTag: "hard-delete",
    auditAction: "tenant.self_deletion_executed",
    stillDue,
    deleteRow: async () => {
      const { count } = await prisma.tenant.deleteMany({
        where: { AND: [stillDue, NO_OPEN_REFUND] },
      });
      return count > 0;
    },
  });
  if (outcome === "skipped") {
    return { status: "skipped", reason: "state_changed" };
  }

  logger.info(
    { tenantId },
    "hard-delete: self-deletion completed"
  );

  return { status: "deleted" };
}

/**
 * Shared deletion core of executeHardDeletion, purgeArchivedTenant and
 * purgeSuspendedTenant.
 *
 * Throws (before deleting or mailing anything) when the storage prefix
 * cleanup cannot be queued, the Stripe subscription cannot be cancelled or
 * an owed refund fails; the caller's sweeper retries on its next tick.
 * Throws without having deleted any object when the cascade fails.
 * Returns "skipped" without audit or mail when deleteRow matched nothing
 * (the tenant's state changed after the caller checked it).
 */
async function deleteTenantCompletely(opts: {
  tenant: {
    id: string;
    name: string;
    stripeCustomerId: string | null;
    stripeCancelFailedAt?: Date | null;
    users: Array<{ email: string | null; locale: string | null }>;
  };
  logTag: "hard-delete" | "billing-purge";
  auditAction: "tenant.self_deletion_executed" | "tenant.billing_purge_executed";
  /** The state the caller checked. */
  stillDue: Prisma.TenantWhereInput;
  /** Deletes the tenant row (cascade) only if it is still in the state the
   *  caller checked; true if it was deleted. */
  deleteRow: () => Promise<boolean>;
}): Promise<"deleted" | "skipped"> {
  const { tenant, logTag } = opts;
  const tenantId = tenant.id;
  const storagePrefix = tenantStoragePrefix(tenantId);

  // 1. Collect the mail recipients (BEFORE the user records are gone),
  // with their language: a later lookup would find nothing.
  const ownerRecipients = tenant.users
    .filter((u): u is typeof u & { email: string } => Boolean(u.email))
    .map((u) => ({ email: u.email, locale: normalizeLocale(u.locale) }));

  // 2. Whole storage prefix t/<tenantId>/ (ZIP caches, exports, HLS,
  //    gallery/brand/appearance/page assets, …). The job needs only the
  //    tenant id, so it does not depend on rows the cascade removes, and
  //    it still runs if this process dies right after the cascade. The
  //    worker waits until the tenant row is gone. A queue failure (or
  //    timeout) aborts the run here, before anything is deleted.
  await enqueueTenantStorageCleanup(tenantId);

  // 3. No charges for a studio that no longer exists. After the cascade no
  //    webhook would find the tenant, so nobody would notice. Checked again
  //    first: the subscription of a studio that was taken back while the
  //    cleanup was queued must keep running. A studio purged for not paying
  //    is kept if Stripe says it does pay.
  if (!(await prisma.tenant.findFirst({ where: opts.stillDue, select: { id: true } }))) {
    logger.warn({ tenantId }, `${logTag}: tenant changed before the delete, skipped`);
    return "skipped";
  }
  const { canceled } = await cancelSubscriptionImmediately(
    tenantId,
    logTag === "billing-purge" ? { refuseIfPaying: true } : undefined
  );
  // Money still owed for an early deletion, before the rows that say to whom
  // are gone.
  const waits = await refundEarlyDeletion(tenantId, {
    recheck: canceled,
    failedSince: tenant.stripeCancelFailedAt,
  });
  if (waits) throw new Error("a bank debit is still processing and may have to be refunded");

  // 4. DB cascade delete, conditional on the checked state. Every FK to
  //    tenants is ON DELETE CASCADE in the database (no Prisma relation
  //    emulation), so deleteMany cascades like delete. If nothing matched,
  //    the tenant was cancelled/reactivated in the meantime: it keeps all
  //    its data, and the queued cleanup job deletes nothing while the row
  //    exists.
  if (!(await opts.deleteRow())) {
    logger.warn(
      { tenantId },
      `${logTag}: tenant changed before the delete (cancelled or reactivated), skipped`
    );
    return "skipped";
  }

  // 5. Once more after the cascade, for objects that in-flight jobs
  //    (renditions, ZIP builds) wrote after the first run. Best effort:
  //    the first job already covers everything that existed before.
  let postCascadeCleanup: "queued" | "failed" = "queued";
  await enqueueTenantStorageCleanup(tenantId).catch((err) => {
    postCascadeCleanup = "failed";
    logger.warn({ err, tenantId }, `${logTag}: post-cascade storage cleanup enqueue failed`);
  });

  // 6. Audit event right after the cascade (super-admin level, because
  //    the tenant id no longer exists).
  await logEvent({
    tenantId: null, // global event after the delete
    actorType: "system",
    actorId: "sweeper",
    action: opts.auditAction,
    targetType: "tenant",
    targetId: tenantId,
    payload: {
      studioName: tenant.name,
      storagePrefix,
      postCascadeCleanup,
      stripeCustomerId: tenant.stripeCustomerId,
      ownerEmailsNotified: ownerRecipients.length,
    },
  });

  // 7. Mails only after the deletion went through (a retry would send
  //    them twice otherwise).
  for (const r of ownerRecipients) {
    try {
      const tpl = tmplDeletionExecuted({
        studioName: tenant.name,
        locale: r.locale,
      });
      await sendMail({ to: r.email, ...tpl });
    } catch (err) {
      logger.warn({ err, tenantId }, `${logTag}: executed-mail failed (continuing)`);
    }
  }

  return "deleted";
}

/**
 * Helper: mail to every owner of a tenant. Used by both requestDeletion
 * and cancelDeletion.
 */
async function notifyAllOwners(
  tenantId: string,
  kind: "requested" | "cancelled",
  opts: { studioName: string; scheduledFor?: Date; refunded?: boolean }
): Promise<void> {
  try {
    const owners = await prisma.user.findMany({
      where: { tenantId, role: "owner" },
      select: { email: true, name: true, locale: true },
    });

    for (const owner of owners) {
      const tpl =
        kind === "requested"
          ? tmplDeletionRequested({
              locale: normalizeLocale(owner.locale),
              displayName: owner.name,
              studioName: opts.studioName,
              scheduledFor: opts.scheduledFor!,
              cancelUrl: `${config.PUBLIC_URL}/studio/settings/account`,
            })
          : tmplDeletionCancelled({
              refunded: opts.refunded ?? false,
              locale: normalizeLocale(owner.locale),
              displayName: owner.name,
              studioName: opts.studioName,
            });
      await sendMail({ to: owner.email, ...tpl });
    }
  } catch (err) {
    logger.warn(
      { err, tenantId, kind },
      "notifyAllOwners failed (not critical, deletion state already updated)"
    );
  }
}

/**
 * Billing-archive purge — final deletion of an archived studio once its
 * retention period ended (BillingSubscription.purgeScheduledFor).
 *
 * Unlike executeHardDeletion (owner self-deletion) there is NO
 * pending_deletion grace period here: the tenant is a regular 'active' one
 * whose subscription has long been inactive. The deletion core (storage
 * prefix + cascade + audit + mail) is deleteTenantCompletely, shared with
 * executeHardDeletion.
 *
 * Reactivation clears BillingSubscription.readOnlySince and the archive
 * flags together. Studios reactivated by an older version may still carry
 * the flags of an earlier archive.
 * The purge therefore also requires archivedSince >= readOnlySince: the
 * archive must belong to the current read-only phase, otherwise a studio
 * whose subscription lapses again would be deleted on the old date.
 * The delete is conditional on all of this and on status 'active', and it
 * locks the subscription row first, so a reactivation (or a new read-only
 * phase) that is being written is waited for and then wins.
 */
export async function purgeArchivedTenant(tenantId: string): Promise<{
  status: "deleted" | "skipped";
  reason?: string;
}> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: {
      id: true,
      name: true,
      status: true,
      stripeCustomerId: true,
      users: {
        where: { role: "owner" },
        select: { email: true, name: true, locale: true },
      },
      subscription: {
        select: {
          readOnlySince: true,
          archivedSince: true,
          purgeScheduledFor: true,
        },
      },
    },
  });

  if (!tenant) {
    return { status: "skipped", reason: "not_found" };
  }
  // Only regular tenants are deleted this way. suspended/archived (super
  // admin) and pending_deletion (self-deletion) have their own paths.
  if (tenant.status !== "active") {
    return {
      status: "skipped",
      reason: `unexpected_status:${tenant.status}`,
    };
  }

  const sub = tenant.subscription;
  if (
    !sub?.readOnlySince ||
    !sub.archivedSince ||
    !sub.purgeScheduledFor ||
    sub.purgeScheduledFor > new Date() ||
    sub.archivedSince < sub.readOnlySince
  ) {
    return { status: "skipped", reason: "not_due" };
  }

  logger.info(
    { tenantId, studioName: tenant.name },
    "billing-purge: starting archived-tenant deletion"
  );

  const stillDue: Prisma.TenantWhereInput = {
    id: tenantId,
    status: "active",
    subscription: {
      is: {
        readOnlySince: { not: null },
        archivedSince: {
          not: null,
          gte: prisma.billingSubscription.fields.readOnlySince,
        },
        purgeScheduledFor: { lte: new Date() },
      },
    },
  };
  const outcome = await deleteTenantCompletely({
    tenant,
    logTag: "billing-purge",
    auditAction: "tenant.billing_purge_executed",
    stillDue,
    deleteRow: () => deleteUnpaidTenant(tenantId, stillDue),
  });
  if (outcome === "skipped") {
    return { status: "skipped", reason: "state_changed" };
  }

  logger.info({ tenantId }, "billing-purge: completed");
  return { status: "deleted" };
}

/**
 * The conditional delete of both purges for non-payment.
 *
 * The reactivation writes the subscription row, not the tenant row, so the
 * row lock of the DELETE alone would not wait for it. Lock the subscription
 * row first (same transaction): a reactivation still in progress is waited
 * for, and the DELETE that follows (new snapshot under READ COMMITTED) sees
 * it and matches nothing. A suspension by hand or a deletion request writes
 * the tenant row, where the DELETE itself waits and checks again.
 */
async function deleteUnpaidTenant(
  tenantId: string,
  stillDue: Prisma.TenantWhereInput
): Promise<boolean> {
  const [, { count }] = await prisma.$transaction([
    prisma.$queryRaw`SELECT 1 FROM "billing_subscriptions" WHERE "tenantId" = ${tenantId}::uuid FOR UPDATE`,
    prisma.tenant.deleteMany({ where: { AND: [stillDue, NO_OPEN_REFUND] } }),
  ]);
  return count > 0;
}

/**
 * Final deletion of a studio that billing suspended, 90 days after the
 * suspension and only after both reminders (see suspension-purge.ts). Same
 * deletion core as purgeArchivedTenant. A studio that pays, is suspended by
 * hand or asks for its own deletion in the meantime no longer matches.
 */
export async function purgeSuspendedTenant(tenantId: string): Promise<{
  status: "deleted" | "skipped";
  reason?: string;
}> {
  const due: Prisma.TenantWhereInput = {
    AND: [{ id: tenantId }, suspensionPurgeDue(new Date())],
  };
  const tenant = await prisma.tenant.findFirst({
    where: due,
    select: {
      id: true,
      name: true,
      stripeCustomerId: true,
      billingSuspendedAt: true,
      users: {
        where: { role: "owner" },
        select: { email: true, name: true, locale: true },
      },
    },
  });
  if (!tenant) return { status: "skipped", reason: "not_due" };

  // Still the same read-only phase: it starts over just before a super admin
  // lifts the suspension.
  const stillDue: Prisma.TenantWhereInput = {
    AND: [
      due,
      { subscription: { is: { readOnlySince: { lte: tenant.billingSuspendedAt! } } } },
    ],
  };
  const outcome = await deleteTenantCompletely({
    tenant,
    logTag: "billing-purge",
    auditAction: "tenant.billing_purge_executed",
    stillDue,
    deleteRow: () => deleteUnpaidTenant(tenantId, stillDue),
  });
  return outcome === "deleted"
    ? { status: "deleted" }
    : { status: "skipped", reason: "state_changed" };
}
