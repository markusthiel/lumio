-- zip_downloads.buildToken: which worker run currently builds this ZIP.
--
-- A row is reused when a ZIP is requested again. Without a token, a build
-- that started before a file was hidden or deleted could still mark the row
-- as ready afterwards. The worker sets the token when it takes the row and
-- publishes the result only while the token is unchanged.
--
-- Nullable and without a default: no table rewrite, existing rows stay
-- valid, and worker versions that do not know the column keep working.
ALTER TABLE "zip_downloads" ADD COLUMN "buildToken" TEXT;
