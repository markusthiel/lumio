/**
 * Lumio API — mails about a payment that failed (SaaS only).
 *
 * While a subscription is past_due the studio stays usable for 30 days
 * (PAST_DUE_LIMIT_DAYS in the worker), then it becomes read-only. Every owner
 * gets one mail when the payment failed and one a week before that day, with
 * the amount, the day and the way to the billing page. They belong to the
 * contract: the switches for marketing mails do not apply.
 *
 * The first one waits an hour, for the owner who simply takes another card.
 * Stripe is asked before each mail, so nobody is reminded who has paid, or
 * whose payment is on its way (a direct debit takes days).
 *
 * The times belong to the current past_due phase: older ones do not count.
 * They are set before the mail is sent, because every API instance runs this,
 * and reset if nobody could be reached.
 */
import type Stripe from "stripe";

import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { logEvent } from "./audit.js";
import { normalizeLocale } from "./mail-i18n.js";
import { sendMail, tmplPaymentFailed } from "./mail.js";
import { getStripe, isStripeEnabled } from "./stripe-client.js";
import { tenantPublicOrigin } from "./tenant.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const USABLE_DAYS = 30;
const WAIT_MS = HOUR_MS;
const REMINDER_LEAD_MS = 7 * DAY_MS;
/** Between the two mails, if the first one was late. */
const MIN_GAP_MS = 3 * DAY_MS;

/**
 * The day the studio becomes read-only at the earliest. If Stripe gives up
 * and ends the subscription, a monthly one is only usable until the end of
 * its period, which can be a little less than 30 days.
 */
export function usableUntil(pastDueSince: Date, periodEnd: Date | null): Date {
  const limit = new Date(pastDueSince.getTime() + USABLE_DAYS * DAY_MS);
  const counts = periodEnd && periodEnd.getTime() - pastDueSince.getTime() > REMINDER_LEAD_MS;
  return counts && periodEnd < limit ? periodEnd : limit;
}

/** What is open at Stripe; null if nothing is, or a payment is on its way. */
async function openAmount(
  subscriptionId: string
): Promise<{ cents: number; currency: string } | null> {
  const stripe = getStripe();
  const open = await stripe.invoices.list({
    subscription: subscriptionId,
    status: "open",
    limit: 10,
  });
  let cents = 0;
  for (const { id } of open.data) {
    const invoice = await stripe.invoices.retrieve(id!, {
      expand: ["payments.data.payment.payment_intent"],
    });
    if (invoice.status !== "open") continue;
    const processing = (invoice.payments?.data ?? []).some((p) => {
      const intent = p.payment.payment_intent as Stripe.PaymentIntent | string | undefined;
      return typeof intent === "object" && intent.status === "processing";
    });
    if (processing) return null;
    cents += invoice.amount_remaining;
  }
  return cents > 0 ? { cents, currency: open.data[0]!.currency.toUpperCase() } : null;
}

type Kind = "first" | "reminder";

const FIELD = {
  first: "paymentFailedMailedAt",
  reminder: "paymentFailedReminderMailedAt",
} as const;

export function dueMail(
  sub: {
    pastDueSince: Date;
    currentPeriodEnd: Date | null;
    paymentFailedMailedAt: Date | null;
    paymentFailedReminderMailedAt: Date | null;
  },
  now: Date
): Kind | null {
  const since = sub.pastDueSince;
  const sent = (at: Date | null) => (at && at >= since ? at : null);
  const until = usableUntil(since, sub.currentPeriodEnd);
  if (until <= now) return null;
  const first = sent(sub.paymentFailedMailedAt);
  if (!first) return now.getTime() - since.getTime() >= WAIT_MS ? "first" : null;
  if (sent(sub.paymentFailedReminderMailedAt)) return null;
  const late = until.getTime() - now.getTime() <= REMINDER_LEAD_MS;
  return late && now.getTime() - first.getTime() >= MIN_GAP_MS ? "reminder" : null;
}

export async function sendPaymentFailedMails(now = new Date()): Promise<void> {
  if (!isStripeEnabled()) return;
  const subs = await prisma.billingSubscription.findMany({
    where: {
      status: "past_due",
      pastDueSince: { not: null },
      readOnlySince: null,
      comped: false,
      stripeSubscriptionId: { not: null },
      tenant: { status: "active" },
    },
    select: {
      tenantId: true,
      stripeSubscriptionId: true,
      pastDueSince: true,
      currentPeriodEnd: true,
      paymentFailedMailedAt: true,
      paymentFailedReminderMailedAt: true,
      tenant: {
        select: {
          name: true,
          slug: true,
          customDomain: true,
          users: {
            where: { role: "owner", status: "active" },
            select: { email: true, name: true, locale: true },
          },
        },
      },
    },
  });

  for (const sub of subs) {
    const pastDueSince = sub.pastDueSince!;
    const kind = dueMail({ ...sub, pastDueSince }, now);
    if (!kind || sub.tenant.users.length === 0) continue;
    try {
      const open = await openAmount(sub.stripeSubscriptionId!);
      if (!open) continue;
      const until = usableUntil(pastDueSince, sub.currentPeriodEnd);
      const billingUrl = `${await tenantPublicOrigin(sub.tenant)}/studio/billing`;

      const field = FIELD[kind];
      const claimed = await prisma.billingSubscription.updateMany({
        where: { tenantId: sub.tenantId, status: "past_due", [field]: sub[field] },
        data: { [field]: now },
      });
      if (claimed.count === 0) continue;

      let sent = 0;
      for (const owner of sub.tenant.users) {
        const ok = await sendMail({
          to: owner.email,
          ...tmplPaymentFailed({
            locale: normalizeLocale(owner.locale),
            displayName: owner.name,
            studioName: sub.tenant.name,
            reminder: kind === "reminder",
            open,
            until,
            billingUrl,
          }),
        });
        if (ok) sent++;
      }
      if (sent === 0) {
        await prisma.billingSubscription.updateMany({
          where: { tenantId: sub.tenantId, [field]: now },
          data: { [field]: sub[field] },
        });
        continue;
      }
      await logEvent({
        tenantId: sub.tenantId,
        actorType: "system",
        actorId: "sweeper",
        action: "billing.payment_failed_mail_sent",
        targetType: "tenant",
        targetId: sub.tenantId,
        payload: {
          reminder: kind === "reminder",
          amountCents: open.cents,
          currency: open.currency,
          usableUntil: until.toISOString(),
        },
      });
      logger.info({ tenantId: sub.tenantId, kind, sent }, "payment_failed_mail.sent");
    } catch (err) {
      logger.warn({ err, tenantId: sub.tenantId }, "payment_failed_mail.failed");
    }
  }
}
