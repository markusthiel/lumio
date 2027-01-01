/**
 * Lumio API — mail before a yearly subscription renews (SaaS only).
 *
 * Yearly subscriptions go on until they are cancelled. Every owner gets a
 * mail 30 days before the next charge, with the date, the amount and how to
 * cancel. It is part of the contract, not marketing: the switches for
 * marketing mails do not apply.
 *
 * renewalReminderFor holds the end of the period the mail was about, so the
 * next one is due a year later. It is set before the mail is sent, because
 * every API instance runs this, and reset if nobody could be reached.
 */
import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { logEvent } from "./audit.js";
import { normalizeLocale } from "./mail-i18n.js";
import { sendMail, tmplRenewalReminder } from "./mail.js";
import { getStripe, isStripeEnabled } from "./stripe-client.js";
import { tenantPublicOrigin } from "./tenant.js";

const DAY_MS = 86_400_000;
const LEAD_DAYS = 30;
/** Later than this the mail goes out without the amount, if Stripe does not
 *  name it. */
const AMOUNT_UNTIL_DAYS = 14;

/** What Stripe will charge, with tax, storage packs and discounts. */
async function nextCharge(
  subscriptionId: string
): Promise<{ cents: number; currency: string } | null> {
  try {
    const invoice = await getStripe().invoices.createPreview({ subscription: subscriptionId });
    return { cents: invoice.amount_due, currency: invoice.currency.toUpperCase() };
  } catch (err) {
    logger.warn({ err, subscriptionId }, "renewal_reminder.preview_failed");
    return null;
  }
}

export async function sendRenewalReminders(now = new Date()): Promise<void> {
  if (!isStripeEnabled()) return;
  const subs = await prisma.billingSubscription.findMany({
    where: {
      status: "active",
      billingInterval: "yearly",
      comped: false,
      cancelAtPeriodEnd: false,
      readOnlySince: null,
      stripeSubscriptionId: { not: null },
      currentPeriodEnd: { gt: now, lte: new Date(now.getTime() + LEAD_DAYS * DAY_MS) },
      tenant: { status: "active" },
    },
    select: {
      tenantId: true,
      stripeSubscriptionId: true,
      currentPeriodEnd: true,
      renewalReminderFor: true,
      plan: { select: { name: true } },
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
    const renewsAt = sub.currentPeriodEnd!;
    if (sub.renewalReminderFor?.getTime() === renewsAt.getTime()) continue;
    if (sub.tenant.users.length === 0) continue;
    try {
      const charge = await nextCharge(sub.stripeSubscriptionId!);
      const daysLeft = (renewsAt.getTime() - now.getTime()) / DAY_MS;
      if (!charge && daysLeft > AMOUNT_UNTIL_DAYS) continue; // next run
      const billingUrl = `${await tenantPublicOrigin(sub.tenant)}/studio/billing`;

      const claimed = await prisma.billingSubscription.updateMany({
        where: {
          tenantId: sub.tenantId,
          renewalReminderFor: sub.renewalReminderFor,
          currentPeriodEnd: renewsAt,
          cancelAtPeriodEnd: false,
        },
        data: { renewalReminderFor: renewsAt },
      });
      if (claimed.count === 0) continue;

      let sent = 0;
      for (const owner of sub.tenant.users) {
        const ok = await sendMail({
          to: owner.email,
          ...tmplRenewalReminder({
            locale: normalizeLocale(owner.locale),
            displayName: owner.name,
            studioName: sub.tenant.name,
            planName: sub.plan.name,
            renewsAt,
            charge,
            billingUrl,
          }),
        });
        if (ok) sent++;
      }
      if (sent === 0) {
        await prisma.billingSubscription.updateMany({
          where: { tenantId: sub.tenantId, renewalReminderFor: renewsAt },
          data: { renewalReminderFor: sub.renewalReminderFor },
        });
        continue;
      }
      await logEvent({
        tenantId: sub.tenantId,
        actorType: "system",
        actorId: "sweeper",
        action: "billing.renewal_reminder_sent",
        targetType: "tenant",
        targetId: sub.tenantId,
        payload: {
          renewsAt: renewsAt.toISOString(),
          amountCents: charge?.cents ?? null,
          currency: charge?.currency ?? null,
        },
      });
      logger.info({ tenantId: sub.tenantId, sent }, "renewal_reminder.sent");
    } catch (err) {
      logger.warn({ err, tenantId: sub.tenantId }, "renewal_reminder.failed");
    }
  }
}
