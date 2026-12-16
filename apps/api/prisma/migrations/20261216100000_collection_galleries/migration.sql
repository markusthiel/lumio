-- #104 collection galleries: a gallery of kind "collection" references files
-- of other galleries instead of holding its own. No copies.
ALTER TABLE "galleries" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'standard';

CREATE TABLE "gallery_file_links" (
    "galleryId" UUID NOT NULL,
    "fileId" UUID NOT NULL,
    "sortIndex" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "gallery_file_links_pkey" PRIMARY KEY ("galleryId","fileId")
);

CREATE INDEX "gallery_file_links_fileId_idx" ON "gallery_file_links"("fileId");
CREATE INDEX "gallery_file_links_galleryId_sortIndex_idx" ON "gallery_file_links"("galleryId", "sortIndex");

ALTER TABLE "gallery_file_links" ADD CONSTRAINT "gallery_file_links_galleryId_fkey" FOREIGN KEY ("galleryId") REFERENCES "galleries"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "gallery_file_links" ADD CONSTRAINT "gallery_file_links_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Comments remember the gallery they were written in: a file can now appear
-- in several galleries, and feedback stays separate per gallery.
ALTER TABLE "comments" ADD COLUMN "galleryId" UUID;
UPDATE "comments" c SET "galleryId" = f."galleryId" FROM "files" f WHERE f.id = c."fileId";
CREATE INDEX "comments_galleryId_idx" ON "comments"("galleryId");
ALTER TABLE "comments" ADD CONSTRAINT "comments_galleryId_fkey" FOREIGN KEY ("galleryId") REFERENCES "galleries"("id") ON DELETE CASCADE ON UPDATE CASCADE;
