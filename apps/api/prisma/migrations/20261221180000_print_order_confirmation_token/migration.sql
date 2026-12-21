-- Confirmation token of a print order (#134). Only its SHA-256 hash is
-- stored. The order number alone (LP-YYYYMMDD-XXXX) is guessable, so the
-- public confirmation route also needs the token from the buyer's URL.
--
-- Existing orders get the hash of a random value that is never stored or
-- sent anywhere: their old confirmation links (without a token) can only
-- be opened through the e-mail check. Uses core functions only
-- (gen_random_uuid, sha256: PostgreSQL 13+), no pgcrypto needed.
ALTER TABLE "print_orders" ADD COLUMN "confirmationTokenHash" TEXT;

UPDATE "print_orders"
SET "confirmationTokenHash" = encode(
  sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text, 'UTF8')),
  'hex'
)
WHERE "confirmationTokenHash" IS NULL;

ALTER TABLE "print_orders" ALTER COLUMN "confirmationTokenHash" SET NOT NULL;
