-- Final deletion of studios suspended by billing: the date the owners were
-- told, when all of them had got the first and the second mail, and who got
-- which. Nullable or with a constant default: no table rewrite.
ALTER TABLE "tenants"
  ADD COLUMN "billingPurgeAt" TIMESTAMP(3),
  ADD COLUMN "billingPurgeNoticeMailedAt" TIMESTAMP(3),
  ADD COLUMN "billingPurgeFinalMailedAt" TIMESTAMP(3),
  ADD COLUMN "billingPurgeMailedTo" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- Nobody was told about a deletion yet: the 90 days of the studios that are
-- suspended already start with the update. The column otherwise only marks
-- who suspended the studio, so no other rule depends on the old time.
UPDATE "tenants" SET "billingSuspendedAt" = NOW()
WHERE status = 'suspended' AND "billingSuspendedAt" IS NOT NULL;

-- Older versions told the owners of an archived studio that it is deleted on
-- purgeScheduledFor. That date is kept for them. Rows archived from now on
-- keep the default: their owners are told the earlier date.
ALTER TABLE "billing_subscriptions"
  ADD COLUMN "purgeDateAnnounced" BOOLEAN NOT NULL DEFAULT false;
UPDATE "billing_subscriptions" SET "purgeDateAnnounced" = true
WHERE "purgeScheduledFor" IS NOT NULL
  AND "archiveNoticeMailedAt" IS NOT NULL
  AND "archivedSince" >= "readOnlySince";
