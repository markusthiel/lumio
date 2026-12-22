-- Last TOTP time step (30 seconds each, counted from the Unix epoch) whose
-- code was accepted. A code of this step or an earlier one is refused, so a
-- code works only once. NULL = no code used yet.
ALTER TABLE "users" ADD COLUMN "totpLastStep" INTEGER;
ALTER TABLE "super_admins" ADD COLUMN "totpLastStep" INTEGER;
