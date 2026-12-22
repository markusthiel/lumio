-- zip_downloads.requesterHash: who asked for a customer ZIP, as a keyed hash
-- of the share link or client address. Used to limit how many ZIPs one
-- requester can have waiting or being built. No address is stored.
--
-- Nullable and without a default: no table rewrite, and existing rows and
-- older API and worker versions are not affected.
ALTER TABLE "zip_downloads" ADD COLUMN "requesterHash" TEXT;
