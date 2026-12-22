-- Watermark sweep: how often marking a file was started without success, and
-- when last. The worker retries with growing pauses and stops after a few
-- attempts, so a broken file is not processed forever. Reset on success.
--
-- Additive; a constant default does not rewrite the table (PostgreSQL 11+).
ALTER TABLE "files"
  ADD COLUMN "watermarkAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "watermarkAttemptedAt" TIMESTAMP(3);
