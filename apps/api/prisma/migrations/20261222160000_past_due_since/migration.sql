-- Since when a subscription is past_due: after 30 days the studio becomes
-- read-only. The start is unknown for existing rows, so theirs is the update.
ALTER TABLE "billing_subscriptions" ADD COLUMN "pastDueSince" TIMESTAMP(3);
UPDATE "billing_subscriptions" SET "pastDueSince" = NOW() WHERE status = 'past_due';
