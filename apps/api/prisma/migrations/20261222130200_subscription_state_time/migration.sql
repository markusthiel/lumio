-- Age of the stored subscription and of its state, so that late, repeated
-- and out-of-order Stripe events can be told from new ones. NULL (unknown)
-- for existing rows until their next event. Nullable without default: no
-- rewrite.
ALTER TABLE "billing_subscriptions" ADD COLUMN "stripeSubscriptionCreatedAt" TIMESTAMP(3);
ALTER TABLE "billing_subscriptions" ADD COLUMN "stripeStateAt" TIMESTAMP(3);
