-- Refund for studios whose deletion is requested soon after the checkout.
-- Additive, no table rewrite: nullable, or with a constant default.
ALTER TABLE "tenants" ADD COLUMN "deletionRefundState" TEXT;
ALTER TABLE "tenants" ADD COLUMN "deletionRefundRequestedAt" TIMESTAMP(3);
ALTER TABLE "tenants" ADD COLUMN "refundedSubscriptionIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "tenants" ADD COLUMN "deletionRefundPeriodEnd" TIMESTAMP(3);
