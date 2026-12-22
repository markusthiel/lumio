-- Why the Stripe subscription of a studio that is to be deleted or archived
-- could not be cancelled, and since when. Shown to the super admin; the
-- deletion waits until it worked. Nullable without default: no table rewrite.
ALTER TABLE "tenants"
  ADD COLUMN "stripeCancelFailedAt" TIMESTAMP(3),
  ADD COLUMN "stripeCancelError" TEXT;
