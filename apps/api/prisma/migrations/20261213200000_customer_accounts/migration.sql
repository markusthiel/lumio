-- =============================================================================
-- Customer accounts (#100)
-- =============================================================================
-- Purely additive: new tables plus a per-studio switch that defaults to off.
-- Existing gallery links, personal accesses and page passwords are untouched.

ALTER TABLE "tenants" ADD COLUMN "customerAccountsEnabled" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "customer_orgs" (
    "id"        UUID         NOT NULL DEFAULT gen_random_uuid(),
    "tenantId"  UUID         NOT NULL,
    "name"      TEXT         NOT NULL,
    "note"      TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "customer_orgs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "customer_orgs_tenantId_idx" ON "customer_orgs"("tenantId");
ALTER TABLE "customer_orgs" ADD CONSTRAINT "customer_orgs_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "customers" (
    "id"          UUID         NOT NULL DEFAULT gen_random_uuid(),
    "tenantId"    UUID         NOT NULL,
    "orgId"       UUID,
    "email"       CITEXT       NOT NULL,
    "name"        TEXT,
    "status"      TEXT         NOT NULL DEFAULT 'active',
    "locale"      TEXT,
    "lastLoginAt" TIMESTAMP(3),
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"   TIMESTAMP(3) NOT NULL,
    CONSTRAINT "customers_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "customers_tenantId_email_key" ON "customers"("tenantId", "email");
CREATE INDEX "customers_orgId_idx" ON "customers"("orgId");
ALTER TABLE "customers" ADD CONSTRAINT "customers_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "customers" ADD CONSTRAINT "customers_orgId_fkey"
    FOREIGN KEY ("orgId") REFERENCES "customer_orgs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "customer_grants" (
    "id"              UUID         NOT NULL DEFAULT gen_random_uuid(),
    "tenantId"        UUID         NOT NULL,
    "customerId"      UUID,
    "orgId"           UUID,
    "landingPageId"   UUID,
    "galleryAccessId" UUID,
    "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "customer_grants_pkey" PRIMARY KEY ("id"),
    -- exactly one subject and exactly one target
    CONSTRAINT "customer_grants_subject_check"
        CHECK ((("customerId" IS NOT NULL)::int + ("orgId" IS NOT NULL)::int) = 1),
    CONSTRAINT "customer_grants_target_check"
        CHECK ((("landingPageId" IS NOT NULL)::int + ("galleryAccessId" IS NOT NULL)::int) = 1)
);
CREATE INDEX "customer_grants_tenantId_idx" ON "customer_grants"("tenantId");
CREATE INDEX "customer_grants_customerId_idx" ON "customer_grants"("customerId");
CREATE INDEX "customer_grants_orgId_idx" ON "customer_grants"("orgId");
CREATE INDEX "customer_grants_landingPageId_idx" ON "customer_grants"("landingPageId");
CREATE INDEX "customer_grants_galleryAccessId_idx" ON "customer_grants"("galleryAccessId");
-- one grant per subject and target
CREATE UNIQUE INDEX "customer_grants_unique_idx" ON "customer_grants"(
    COALESCE("customerId", '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE("orgId", '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE("landingPageId", '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE("galleryAccessId", '00000000-0000-0000-0000-000000000000'::uuid)
);
ALTER TABLE "customer_grants" ADD CONSTRAINT "customer_grants_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "customer_grants" ADD CONSTRAINT "customer_grants_orgId_fkey"
    FOREIGN KEY ("orgId") REFERENCES "customer_orgs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "customer_grants" ADD CONSTRAINT "customer_grants_landingPageId_fkey"
    FOREIGN KEY ("landingPageId") REFERENCES "landing_pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "customer_grants" ADD CONSTRAINT "customer_grants_galleryAccessId_fkey"
    FOREIGN KEY ("galleryAccessId") REFERENCES "gallery_access"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "customer_sessions" (
    "id"         UUID         NOT NULL DEFAULT gen_random_uuid(),
    "customerId" UUID         NOT NULL,
    "tokenHash"  TEXT         NOT NULL,
    "ipAddress"  TEXT,
    "userAgent"  TEXT,
    "expiresAt"  TIMESTAMP(3) NOT NULL,
    "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "customer_sessions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "customer_sessions_tokenHash_key" ON "customer_sessions"("tokenHash");
CREATE INDEX "customer_sessions_customerId_idx" ON "customer_sessions"("customerId");
ALTER TABLE "customer_sessions" ADD CONSTRAINT "customer_sessions_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "customer_login_tokens" (
    "id"          UUID         NOT NULL DEFAULT gen_random_uuid(),
    "customerId"  UUID         NOT NULL,
    "tokenHash"   TEXT         NOT NULL,
    "kind"        TEXT         NOT NULL DEFAULT 'login',
    "requestedIp" TEXT,
    "expiresAt"   TIMESTAMP(3) NOT NULL,
    "usedAt"      TIMESTAMP(3),
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "customer_login_tokens_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "customer_login_tokens_tokenHash_key" ON "customer_login_tokens"("tokenHash");
CREATE INDEX "customer_login_tokens_customerId_idx" ON "customer_login_tokens"("customerId");
ALTER TABLE "customer_login_tokens" ADD CONSTRAINT "customer_login_tokens_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
