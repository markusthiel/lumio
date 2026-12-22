-- Marks what the billing run did (suspend a studio, archive its galleries),
-- so a reactivation undoes exactly that and never a suspension by a super
-- admin or an archive by the studio. Nullable without default: no rewrite.
ALTER TABLE "tenants" ADD COLUMN "billingSuspendedAt" TIMESTAMP(3);
ALTER TABLE "galleries" ADD COLUMN "billingArchivedAt" TIMESTAMP(3);

-- Existing rows, only where it is certain. The billing run archives the
-- galleries and suspends the studio in one transaction, so both rows carry
-- exactly the same time; a suspension by hand, before or after, does not
-- touch galleries. The missing audit entry alone would prove nothing, because
-- audit writes can fail. Everything else counts as suspended by hand.
-- A studio that has paid since then is released by the next billing run.
UPDATE "tenants" t
SET "billingSuspendedAt" = t."updatedAt"
WHERE t.status = 'suspended'
  AND EXISTS (SELECT 1 FROM "billing_subscriptions" bs WHERE bs."tenantId" = t.id)
  AND EXISTS (
    SELECT 1 FROM "galleries" g
    WHERE g."tenantId" = t.id
      AND g.status = 'archived'
      AND g."updatedAt" = t."updatedAt"
  )
  AND NOT EXISTS (
    SELECT 1 FROM "events" e
    WHERE e."tenantId" = t.id AND e.action = 'super.tenant.suspend'
  );

UPDATE "galleries" g
SET "billingArchivedAt" = g."updatedAt"
FROM "tenants" t
WHERE t.id = g."tenantId"
  AND t."billingSuspendedAt" IS NOT NULL
  AND g.status = 'archived'
  AND g."updatedAt" = t."updatedAt";
