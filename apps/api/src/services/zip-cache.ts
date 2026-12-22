/**
 * Lumio API — ZIP-Cache-Invalidierung
 *
 * Wenn sich der Inhalt einer Galerie ändert (Files hochgeladen, gelöscht,
 * abgelehnt, freigegeben, neu sortiert), sind alle gecachten ZIPs der
 * Galerie veraltet. Customer der sie runterlädt würde ein stale ZIP
 * bekommen (zu viele oder zu wenige Files).
 *
 * Lösung: bei jeder File-Mutation hier durchrufen. Wir setzen die
 * zip_downloads-Einträge auf status='expired'. Der requestZipDownload-
 * Service betrachtet nur status='ready'-Einträge als Cache-Hit — expired
 * läuft automatisch in den Build-Pfad und der Worker baut neu.
 *
 * Die alten S3-Objekte verwaisen. Cleanup-Job dafür ist Roadmap-Item
 * (Storage-GC); heute akzeptieren wir den verwaisten Storage als
 * temporären Trade-off. Bei aktiv genutzten Galerien sind das im
 * Worst-Case ein paar 100 MB pro Galerie pro Monat.
 *
 * Idempotenz: doppelte Aufrufe sind harmlos, das updateMany greift
 * einfach nur ein zweites Mal auf 0 Rows.
 *
 * Collection galleries (#104) show files of other galleries and have ZIPs
 * of their own. When a file changes, pass the result of
 * galleriesShowingFiles() instead of only the file's own gallery.
 */
import type { FastifyBaseLogger } from "fastify";
import { prisma } from "../db.js";

export interface InvalidateOptions {
  /** Logger für Telemetry. Optional — wenn fehlt: stille Operation. */
  log?: Pick<FastifyBaseLogger, "info">;
  /** Begründung für's Log ("file_deleted", "approved", etc.). */
  reason?: string;
}

/**
 * Every gallery whose ZIPs may contain files of `galleryId`: the gallery
 * itself plus the collections that link one of `fileIds` (or, without
 * `fileIds`, any file of the gallery).
 *
 * Before a delete, call this BEFORE deleting: the links cascade with the
 * file, afterwards the collections can no longer be found.
 */
export async function galleriesShowingFiles(
  galleryId: string,
  fileIds?: string[]
): Promise<string[]> {
  const links = await prisma.galleryFileLink.findMany({
    where: fileIds ? { fileId: { in: fileIds } } : { file: { galleryId } },
    select: { galleryId: true },
    distinct: ["galleryId"],
  });
  return [galleryId, ...links.map((l) => l.galleryId)];
}

/** Markiert alle Cache-ZIPs einer Galerie (oder mehrerer) als expired.
 *  Returnt die Anzahl invalidierter Einträge (nur für Telemetry). */
export async function invalidateZipCacheForGallery(
  galleryId: string | string[],
  opts: InvalidateOptions = {}
): Promise<number> {
  // Auch pending/building expiren — sonst gibt der requestZipDownload
  // Service einen ZIP-Build zurück der gerade läuft und Files referen-
  // ziert, die wir gerade gelöscht haben. Worker bricht dann mit
  // NoSuchKey ab (oder skippt seit dem Skip-Fix). Sauberer: gleich
  // expiren, ein Polling-Customer kriegt 'expired' zurück, sein
  // Frontend stößt einen neuen Build an.
  const result = await prisma.zipDownload.updateMany({
    where: {
      galleryId: Array.isArray(galleryId) ? { in: galleryId } : galleryId,
      status: { in: ["ready", "pending", "building"] },
    },
    data: { status: "expired" },
  });

  if (result.count > 0 && opts.log) {
    opts.log.info(
      { galleryId, count: result.count, reason: opts.reason ?? "unspecified" },
      "zip_cache.invalidated"
    );
  }

  return result.count;
}
