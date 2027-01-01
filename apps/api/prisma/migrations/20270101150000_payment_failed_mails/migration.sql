-- Mails about a payment that failed: when the owners got the first one and
-- the reminder. Nullable without a default: no table rewrite.
ALTER TABLE "billing_subscriptions"
  ADD COLUMN "paymentFailedMailedAt" TIMESTAMP(3),
  ADD COLUMN "paymentFailedReminderMailedAt" TIMESTAMP(3);
