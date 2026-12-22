-- When a studio got its one-time week before the suspension or purge, after
-- its owner cancelled the deletion. Nullable without default: no rewrite.
ALTER TABLE "billing_subscriptions" ADD COLUMN "reclaimGraceAt" TIMESTAMP(3);
