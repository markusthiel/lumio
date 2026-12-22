-- Bounded retries for Stripe events that failed or got stuck. A constant
-- default does not rewrite the table; older workers ignore both columns.
ALTER TABLE "stripe_webhook_events" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "stripe_webhook_events" ADD COLUMN "lastAttemptAt" TIMESTAMP(3);
