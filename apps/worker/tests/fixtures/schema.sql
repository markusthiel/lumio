-- =============================================================================
-- Lumio Worker — Test-DB Schema
--
-- Minimaler Schema-Dump für die Integration-Tests. Enthält NUR die Tabellen,
-- die der Worker-Code anfasst (process_file, process_watermark, build_zip).
-- 
-- Bei Schema-Änderungen in apps/api/prisma/schema.prisma die relevanten
-- Felder hier nachpflegen. Diese Datei ist absichtlich dupliziert statt
-- aus dem Prisma-Schema generiert, damit Worker-Tests ohne Node.js laufen.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "citext";

-- Minimal stub für tenants
CREATE TABLE tenants (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        TEXT UNIQUE NOT NULL,
  name        TEXT NOT NULL,
  "watermarkText"     TEXT,
  "watermarkImageKey" TEXT,
  "createdAt" TIMESTAMP(3) DEFAULT NOW(),
  "updatedAt" TIMESTAMP(3) DEFAULT NOW()
);

-- Minimal stub für users (nur damit ownerId-FK aufgehen würde — wir setzen
-- ihn aber nicht, deswegen reicht das hier)
CREATE TABLE users (
  id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email     CITEXT NOT NULL,
  "tenantId" UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE
);

CREATE TABLE galleries (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "tenantId"    UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  "ownerId"     UUID,
  slug          TEXT UNIQUE NOT NULL,
  title         TEXT NOT NULL,
  description   TEXT,
  mode          TEXT NOT NULL DEFAULT 'sharing',
  status        TEXT NOT NULL DEFAULT 'draft',
  "downloadEnabled"   BOOLEAN DEFAULT TRUE,
  "watermarkEnabled"  BOOLEAN DEFAULT FALSE,
  "commentsEnabled"   BOOLEAN DEFAULT TRUE,
  "ratingsEnabled"    BOOLEAN DEFAULT TRUE,
  "createdAt"   TIMESTAMP(3) DEFAULT NOW(),
  "updatedAt"   TIMESTAMP(3) DEFAULT NOW()
);

CREATE TABLE files (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "galleryId"   UUID NOT NULL REFERENCES galleries(id) ON DELETE CASCADE,
  "originalFilename" TEXT NOT NULL,
  "storageKey"  TEXT NOT NULL,
  "mimeType"    TEXT NOT NULL,
  "sizeBytes"   BIGINT NOT NULL,
  kind          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',
  width         INTEGER,
  height        INTEGER,
  "errorMessage" TEXT,
  "watermarkAttempts"    INTEGER NOT NULL DEFAULT 0,
  "watermarkAttemptedAt" TIMESTAMP(3),
  "publicVisibility"     TEXT NOT NULL DEFAULT 'visible',
  "sortIndex"   INTEGER DEFAULT 0,
  "sectionId"   UUID,
  "takenAt"     TIMESTAMP(3),
  exif          JSONB,
  sha256        TEXT,
  "createdAt"   TIMESTAMP(3) DEFAULT NOW(),
  "updatedAt"   TIMESTAMP(3) DEFAULT NOW()
);

-- Minimal stub: the watermark sweep skips archived studios
CREATE TABLE billing_subscriptions (
  "tenantId"      UUID UNIQUE NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  "archivedSince" TIMESTAMP(3)
);

-- Files linked into a collection gallery (#104)
CREATE TABLE gallery_file_links (
  "galleryId"   UUID NOT NULL REFERENCES galleries(id) ON DELETE CASCADE,
  "fileId"      UUID NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  "sortIndex"   INTEGER NOT NULL DEFAULT 0,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("galleryId", "fileId")
);

-- Tags (camera/keyword metadata, #91/#99)
CREATE TABLE tags (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "tenantId"    UUID NOT NULL,
  name          TEXT NOT NULL,
  color         TEXT NOT NULL DEFAULT '#94a3b8',
  "parentId"    UUID,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT NOW(),
  "updatedAt"   TIMESTAMP(3) NOT NULL
);

CREATE TABLE file_tags (
  "fileId"      UUID NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  "tagId"       UUID NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("fileId", "tagId")
);

CREATE TABLE renditions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "fileId"      UUID NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,
  -- Page index for multi-page documents (PDF); images/videos = 0.
  page          INTEGER NOT NULL DEFAULT 0,
  "storageKey"  TEXT NOT NULL,
  format        TEXT NOT NULL,
  width         INTEGER,
  height        INTEGER,
  "sizeBytes"   BIGINT,
  metadata      JSONB,
  "createdAt"   TIMESTAMP(3) DEFAULT NOW(),
  UNIQUE ("fileId", kind, page)
);

-- ZIP-Downloads — für build_zip-Tests
CREATE TABLE zip_downloads (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "galleryId" UUID NOT NULL REFERENCES galleries(id) ON DELETE CASCADE,
  "accessId"  UUID,
  source      TEXT NOT NULL DEFAULT 'customer',
  "fileIdsHash" TEXT,
  "fileCount"   INTEGER NOT NULL,
  variant       TEXT NOT NULL DEFAULT 'original',
  status        TEXT NOT NULL DEFAULT 'pending',
  "buildToken"  TEXT,
  "storageKey"  TEXT,
  "sizeBytes"   BIGINT,
  "partCount"   INTEGER NOT NULL DEFAULT 0,
  "errorMessage" TEXT,
  "notifiedAt"  TIMESTAMP(3),
  "expiresAt"   TIMESTAMP(3) NOT NULL,
  "createdAt"   TIMESTAMP(3) DEFAULT NOW(),
  "updatedAt"   TIMESTAMP(3) DEFAULT NOW()
);

CREATE TABLE zip_download_parts (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "zipDownloadId" UUID NOT NULL REFERENCES zip_downloads(id) ON DELETE CASCADE,
  "partIndex"     INTEGER NOT NULL,
  label           TEXT,
  "storageKey"    TEXT NOT NULL,
  "sizeBytes"     BIGINT NOT NULL,
  "fileCount"     INTEGER NOT NULL,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT NOW(),
  UNIQUE ("zipDownloadId", "partIndex")
);

CREATE TABLE gallery_sections (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "galleryId" UUID NOT NULL REFERENCES galleries(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  "sortIndex" INTEGER NOT NULL DEFAULT 0
);
