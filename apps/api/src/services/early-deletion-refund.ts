/**
 * Lumio API — refund at the deletion request
 *
 * The owner asked for the deletion within 14 days after the checkout: the
 * last payment goes back at once (deletion-refund.ts), and the paid period
 * ends with it. The deletion can still be cancelled, but the studio is then
 * read-only until a new plan is bought.
 *
 * Not both, studio and money: before any money moves, "pending" and the
 * refunded subscriptions are written under the condition that this request
 * still stands. If the owner takes the studio back first, nothing is refunded
 * and the paid period stays. If the refund is first, endRefundedPeriod takes
 * the period away, at the latest when the deletion is cancelled. The worker
 * ignores late events about these subscriptions (tasks/billing.py).
 *
 * Money that is owed stays owed: "pending" survives a cancelled deletion and
 * is retried by the sweeper until it was paid or Stripe refuses for good. In
 * that case the paid period comes back.
 *
 * Once per studio: otherwise somebody could buy, ask for the deletion, take
 * the studio back and buy again, and use it for ever without paying.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { liftBillingRestrictions } from "./billing-archive.js";
import {
  findPaymentsToRefund,
  findUnknownSubscription,
  findPaymentsInProgress,
  needsRefund,
  refundPayments,
  requireKnownSubscriptions,
  type DeletionRefund,
  type PaymentToRefund,
  type RefusedRefund,
} from "./deletion-refund.js";
import { sendMail, tmplDeletionRefund } from "./mail.js";
import { normalizeLocale } from "./mail-i18n.js";

/** Same lock order as cancelDeletion, the billing run and the worker. */
async function lockSubscription(tx: Prisma.TransactionClient, tenantId: string) {
  await tx.$queryRaw`SELECT 1 FROM "billing_subscriptions" WHERE "tenantId" = ${tenantId}::uuid FOR UPDATE`;
}

/**
 * Ends the paid period of the stored subscription if it is one of the
 * refunded ones. True if it is. The caller holds the lock.
 */
export async function endRefundedPeriod(
  tx: Prisma.TransactionClient,
  tenantId: string,
  subscriptionIds: string[]
): Promise<boolean> {
  if (subscriptionIds.length === 0) return false;
  const now = new Date();
  const where = { tenantId, stripeSubscriptionId: { in: subscriptionIds } };
  await tx.billingSubscription.updateMany({
    where: { ...where, readOnlySince: null },
    data: { readOnlySince: now },
  });
  const { count } = await tx.billingSubscription.updateMany({
    where,
    data: { status: "canceled", currentPeriodEnd: now, pastDueSince: null },
  });
  return count > 0;
}

/**
 * Refunds an early deletion, or finishes a refund that was started. Does
 * nothing if there is nothing to refund. Call it only after the
 * subscriptions were cancelled. Throws if Stripe fails; the error is stored
 * where the super admin sees it, and calling again continues. True if a bank
 * debit is still on its way, so that there may be more to refund.
 */
export async function refundEarlyDeletion(
  tenantId: string,
  opts: {
    /** Look again although this request is settled: something was cancelled
     *  since, so it may have been paid. */
    recheck?: boolean;
    /** Since when it fails, if the caller cleared the stored error. */
    failedSince?: Date | null;
  } = {}
): Promise<boolean> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: {
      name: true,
      status: true,
      stripeCustomerId: true,
      stripeCancelFailedAt: true,
      selfDeletionRequestedAt: true,
      deletionRefundState: true,
      deletionRefundRequestedAt: true,
      refundedSubscriptionIds: true,
      subscription: {
        select: { stripeSubscriptionId: true, stripeSubscriptionCreatedAt: true },
      },
      users: { where: { role: "owner" }, select: { email: true, locale: true } },
    },
  });
  if (!tenant) return false;
  const state = tenant.deletionRefundState;
  const refundedFor = tenant.deletionRefundRequestedAt;
  const resuming = state === "pending" && refundedFor !== null;
  if (!resuming) {
    if (tenant.status !== "pending_deletion" || !tenant.selfDeletionRequestedAt) return false;
    if (state === "settled" && !opts.recheck) return false;
    // Once per studio, see above.
    if (refundedFor && refundedFor.getTime() !== tenant.selfDeletionRequestedAt.getTime()) return false;
  }
  const requestedAt = resuming ? refundedFor : tenant.selfDeletionRequestedAt!;
  const stripeSubscriptionId = tenant.subscription?.stripeSubscriptionId ?? null;

  try {
    const studio = {
      tenantId,
      stripeCustomerId: tenant.stripeCustomerId,
      stripeSubscriptionId,
      requestedAt,
    };
    const inProgress = await findPaymentsInProgress(studio);
    const all = await findPaymentsToRefund({
      ...studio,
      // The studio may have been taken back since, and pay for a new plan.
      ...(resuming && { onlySubscriptions: tenant.refundedSubscriptionIds }),
    });
    if (resuming) {
      await requireKnownSubscriptions(tenant.refundedSubscriptionIds);
      return finish(tenant, tenantId, all, await refundPayments(tenantId, all), inProgress);
    }

    const waits = inProgress.length > 0;
    const payments = all.filter((p) => p.amount > 0);
    const unknown = await findUnknownSubscription({
      stripeSubscriptionId,
      subscriptionCreatedAt: tenant.subscription?.stripeSubscriptionCreatedAt ?? null,
      requestedAt,
    });
    const owed = payments.filter(needsRefund).map((p) => p.subscriptionId);
    // Without a payment to refund, this only names the refused ones.
    const refused = owed.length === 0 ? (await refundPayments(tenantId, payments)).refused : [];
    if (unknown) refused.push(unknown);
    const started = await prisma.$transaction(async (tx) => {
      await lockSubscription(tx, tenantId);
      const sub = await tx.billingSubscription.findUnique({
        where: { tenantId },
        select: { stripeSubscriptionId: true, currentPeriodEnd: true, readOnlySince: true },
      });
      const endsStored = owed.includes(sub?.stripeSubscriptionId ?? "");
      const { count } = await tx.tenant.updateMany({
        where: {
          id: tenantId,
          status: "pending_deletion",
          selfDeletionRequestedAt: requestedAt,
          deletionRefundState: state,
        },
        data: owed.length
          ? {
              deletionRefundState: "pending",
              deletionRefundRequestedAt: requestedAt,
              refundedSubscriptionIds: [...new Set([...tenant.refundedSubscriptionIds, ...owed])],
              ...(endsStored && {
                deletionRefundPeriodEnd: sub!.readOnlySince ? null : sub!.currentPeriodEnd,
              }),
            }
          : { deletionRefundState: waits ? null : "settled" },
      });
      if (count > 0) await audit(tx, tenantId, [], refused);
      return count > 0;
    });
    // Taken back, or another run was faster.
    if (!started || owed.length === 0) return waits;
    return finish(tenant, tenantId, all, await refundPayments(tenantId, all), inProgress);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await prisma.tenant.updateMany({
      where: { id: tenantId },
      data: {
        stripeCancelFailedAt: tenant.stripeCancelFailedAt ?? opts.failedSince ?? new Date(),
        stripeCancelError: `Refund: ${message}`.slice(0, 500),
      },
    });
    throw err;
  }
}

/**
 * Settles the refund: by one run, with the audit entries in the same
 * transaction. The paid period ends for refunded subscriptions. It goes on if
 * Stripe refused every refund of the stored one.
 */
async function finish(
  tenant: Studio,
  tenantId: string,
  /** Everything found, earlier refunds included. */
  payments: PaymentToRefund[],
  { refunds, refused }: { refunds: DeletionRefund[]; refused: RefusedRefund[] },
  inProgress: string[]
): Promise<boolean> {
  const refunded = new Set(
    [...refunds, ...payments.flatMap((p) => p.refunds)].map((r) => r.subscriptionId)
  );
  const looked = new Set(payments.map((p) => p.subscriptionId));
  const { mailed, restored } = await prisma.$transaction(async (tx) => {
    await lockSubscription(tx, tenantId);
    const current = await tx.tenant.findFirst({
      where: { id: tenantId, deletionRefundState: "pending" },
      select: {
        refundedSubscriptionIds: true,
        deletionRefundRequestedAt: true,
        deletionRefundPeriodEnd: true,
        selfDeletionRequestedAt: true,
      },
    });
    if (!current) return { mailed: [], restored: false };
    const refusedIds = current.refundedSubscriptionIds.filter(
      (id) => looked.has(id) && !refunded.has(id)
    );
    // Without a payment (refunded by hand, for example) the period is over.
    const ids = current.refundedSubscriptionIds.filter((id) => !refusedIds.includes(id));
    // Nothing was refunded, and the owner has asked again since.
    const askedAgain =
      ids.length === 0 &&
      current.selfDeletionRequestedAt !== null &&
      current.selfDeletionRequestedAt.getTime() !== current.deletionRefundRequestedAt?.getTime();
    await tx.tenant.updateMany({
      where: { id: tenantId, deletionRefundState: "pending" },
      data: {
        // A debit for a refunded subscription is owed as well when it arrives.
        deletionRefundState: inProgress.some((id) => ids.includes(id))
          ? "pending"
          : inProgress.length > 0 || askedAgain
            ? null
            : "settled",
        refundedSubscriptionIds: ids,
        ...(ids.length === 0 && { deletionRefundRequestedAt: null }),
        deletionRefundPeriodEnd: null,
        stripeCancelFailedAt: null,
        stripeCancelError: null,
      },
    });
    await endRefundedPeriod(tx, tenantId, ids);
    const end = current.deletionRefundPeriodEnd;
    let restored = false;
    if (end) {
      // Read-only only because the studio was taken back in the meantime.
      const { count } = await tx.billingSubscription.updateMany({
        where: {
          tenantId,
          stripeSubscriptionId: { in: refusedIds },
          readOnlySince: { not: null },
        },
        data: { currentPeriodEnd: end, ...(end > new Date() && { readOnlySince: null }) },
      });
      restored = count > 0 && end > new Date();
    }
    return { mailed: await audit(tx, tenantId, refunds, refused), restored };
  });
  // The rest, if billing had locked or archived it by then.
  if (restored) await liftBillingRestrictions(tenantId);
  await mailRefunds(tenant, tenantId, mailed);
  return inProgress.length > 0;
}

type Studio = { name: string; users: { email: string | null; locale: string | null }[] };

/** Writes what is not in the audit log yet; returns the new refunds. */
async function audit(
  tx: Prisma.TransactionClient,
  tenantId: string,
  refunds: DeletionRefund[],
  refused: RefusedRefund[]
): Promise<DeletionRefund[]> {
  const REFUNDED = "tenant.self_deletion_refunded";
  const REFUSED = "tenant.self_deletion_refund_refused";
  const key = (action: string, p: { refundId?: string; chargeId?: string; subscriptionId: string }) =>
    [action, p.refundId ?? p.chargeId ?? p.subscriptionId].join(" ");
  const events = [
    ...refunds.map((payload) => ({ action: REFUNDED, payload })),
    ...refused.map((payload) => ({ action: REFUSED, payload })),
  ];
  if (events.length === 0) return [];
  const known = await tx.event.findMany({
    where: { targetType: "tenant", targetId: tenantId, action: { in: [REFUNDED, REFUSED] } },
    select: { action: true, payload: true },
  });
  const seen = new Set(known.map((e) => key(e.action, e.payload as unknown as DeletionRefund)));
  const fresh = events.filter((e) => !seen.has(key(e.action, e.payload)));
  for (const { action, payload } of fresh) {
    await tx.event.create({
      data: {
        tenantId: null, // stays when the studio is deleted
        actorType: "system",
        actorId: "deletion-refund",
        action,
        targetType: "tenant",
        targetId: tenantId,
        payload: { ...payload },
      },
    });
  }
  return refunds.filter((r) => !seen.has(key(REFUNDED, r)));
}

async function mailRefunds(
  tenant: Studio,
  tenantId: string,
  refunds: DeletionRefund[]
): Promise<void> {
  if (refunds.length === 0) return;
  for (const { email, locale } of tenant.users) {
    if (!email) continue;
    try {
      const mail = tmplDeletionRefund({
        studioName: tenant.name,
        refunds,
        locale: normalizeLocale(locale),
      });
      await sendMail({ to: email, ...mail });
    } catch (err) {
      logger.warn({ err, tenantId }, "deletion-refund: mail failed (continuing)");
    }
  }
}
