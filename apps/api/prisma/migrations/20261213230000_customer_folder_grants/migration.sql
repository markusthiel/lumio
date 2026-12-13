-- Customer accounts, folders (#100): a folder can be assigned to a customer
-- or company. They then see every gallery in it and its subfolders. The
-- first time they open such a gallery, Lumio creates a share for them with
-- the rights chosen on the folder grant and records it as a grant derived
-- from the folder grant ("viaFolderGrantId"), so removing the folder grant
-- removes the derived ones too. Additive only.

ALTER TABLE "customer_grants"
    ADD COLUMN "folderId"         UUID,
    ADD COLUMN "canDownload"      BOOLEAN,
    ADD COLUMN "canComment"       BOOLEAN,
    ADD COLUMN "canSelect"        BOOLEAN,
    ADD COLUMN "viaFolderGrantId" UUID;

ALTER TABLE "customer_grants" DROP CONSTRAINT "customer_grants_target_check";
ALTER TABLE "customer_grants" ADD CONSTRAINT "customer_grants_target_check"
    CHECK ((("landingPageId" IS NOT NULL)::int
          + ("galleryAccessId" IS NOT NULL)::int
          + ("folderId" IS NOT NULL)::int) = 1);
-- A derived grant always points at the share it created.
ALTER TABLE "customer_grants" ADD CONSTRAINT "customer_grants_derived_check"
    CHECK ("viaFolderGrantId" IS NULL OR "galleryAccessId" IS NOT NULL);

DROP INDEX "customer_grants_unique_idx";
CREATE UNIQUE INDEX "customer_grants_unique_idx" ON "customer_grants"(
    COALESCE("customerId", '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE("orgId", '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE("landingPageId", '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE("galleryAccessId", '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE("folderId", '00000000-0000-0000-0000-000000000000'::uuid)
);
CREATE INDEX "customer_grants_folderId_idx" ON "customer_grants"("folderId");
CREATE INDEX "customer_grants_viaFolderGrantId_idx" ON "customer_grants"("viaFolderGrantId");

ALTER TABLE "customer_grants" ADD CONSTRAINT "customer_grants_folderId_fkey"
    FOREIGN KEY ("folderId") REFERENCES "gallery_folders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "customer_grants" ADD CONSTRAINT "customer_grants_viaFolderGrantId_fkey"
    FOREIGN KEY ("viaFolderGrantId") REFERENCES "customer_grants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
