-- =============================================================================
-- Two-factor authentication for super admins (#85)
-- =============================================================================
-- Same columns as on "users". Purely additive: existing super admins keep
-- logging in with email + password until they enable a second factor.

ALTER TABLE "super_admins"
    ADD COLUMN "totpSecret" TEXT,
    ADD COLUMN "totpEnabled" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "totpBackupCodes" TEXT;
