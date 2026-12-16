/**
 * Lumio API — gallery cover thumbnails
 *
 * One thumbnail per gallery: the hero file if one is set, otherwise the first
 * image by sort order. Shared by the studio gallery list and the landing pages
 * (studio editor, public page and the cover endpoint), so all of them pick the
 * same picture.
 *
 * Only storage keys and sizes come back. Turning a key into a URL is the
 * caller's job (presignGet), because how long that URL may live differs: the
 * studio list is behind a login, the public cover endpoint hands out a link
 * that lives for minutes.
 */
import { Prisma } from "@prisma/client";

import { prisma } from "../db.js";

export interface CoverThumb {
  storageKey: string;
  /** Rendition size in px, null if the worker did not record it. */
  width: number | null;
  height: number | null;
}

/**
 * @param publicOnly  Only consider files a visitor may see (status ready and
 *   publicVisibility visible) when falling back to the first image. Files that
 *   arrived through an upload link and still await approval are hidden, and a
 *   public page must not use one as a cover. The studio list leaves this off:
 *   the studio sees those files anyway. An explicit hero file is honoured in
 *   both cases, it is the studio's own choice (the gallery header does the same).
 */
export async function resolveCoverThumbs(
  galleries: Array<{ id: string; heroFileId: string | null }>,
  opts: { publicOnly?: boolean } = {}
): Promise<Map<string, CoverThumb>> {
  const covers = new Map<string, CoverThumb>();
  if (galleries.length === 0) return covers;
  const ids = galleries.map((g) => g.id);

  // 1) First image per gallery (fallback cover)
  const publicFilter = opts.publicOnly
    ? Prisma.sql`AND f.status = 'ready' AND f."publicVisibility" = 'visible'`
    : Prisma.empty;
  const firstThumbs = await prisma.$queryRaw<
    Array<{
      gid: string;
      key: string;
      width: number | null;
      height: number | null;
    }>
  >`
    SELECT DISTINCT ON (x.gid)
           x.gid AS gid, r."storageKey" AS key, r.width AS width, r.height AS height
    FROM (
      -- own files, plus files a collection gallery references (#104)
      SELECT f."galleryId" AS gid, f.id AS fid, f."sortIndex" AS ord, f."createdAt" AS c
      FROM files f WHERE f."galleryId" = ANY(${ids}::uuid[])
      UNION ALL
      SELECT l."galleryId", l."fileId", l."sortIndex", l."createdAt"
      FROM gallery_file_links l WHERE l."galleryId" = ANY(${ids}::uuid[])
    ) x
    JOIN files f ON f.id = x.fid
    JOIN renditions r ON r."fileId" = f.id AND r.kind = 'thumb'
    WHERE f.kind = 'image' ${publicFilter}
    ORDER BY x.gid, x.ord ASC, x.c ASC
  `;
  for (const row of firstThumbs) {
    covers.set(row.gid, {
      storageKey: row.key,
      width: row.width,
      height: row.height,
    });
  }

  // 2) Hero file override, where set. The file must belong to the gallery that
  //    names it as its hero.
  // A file can be the hero of its own gallery and of collection galleries
  // that reference it (#104), so one file may map to several galleries.
  const galleriesByHeroFile = new Map<string, string[]>();
  for (const g of galleries) {
    if (!g.heroFileId) continue;
    galleriesByHeroFile.set(g.heroFileId, [...(galleriesByHeroFile.get(g.heroFileId) ?? []), g.id]);
  }
  if (galleriesByHeroFile.size > 0) {
    const heroThumbs = await prisma.rendition.findMany({
      where: { fileId: { in: [...galleriesByHeroFile.keys()] }, kind: "thumb" },
      select: {
        storageKey: true,
        width: true,
        height: true,
        file: {
          select: {
            id: true,
            galleryId: true,
            collectionLinks: { select: { galleryId: true } },
          },
        },
      },
    });
    for (const r of heroThumbs) {
      for (const gid of galleriesByHeroFile.get(r.file.id) ?? []) {
        const belongs =
          r.file.galleryId === gid || r.file.collectionLinks.some((l) => l.galleryId === gid);
        if (!belongs) continue;
        covers.set(gid, { storageKey: r.storageKey, width: r.width, height: r.height });
      }
    }
  }

  return covers;
}
