/**
 * Dateien einer Galerie – auch für Sammelgalerien (#104).
 *
 * Eine Standard-Galerie besitzt ihre Dateien (File.galleryId). Eine
 * Sammelgalerie (Gallery.kind = "collection") besitzt keine, sondern
 * verweist über gallery_file_links auf Dateien anderer Galerien.
 *
 * `galleryFilesWhere(id)` deckt beides ab, ohne die Art der Galerie kennen
 * zu müssen: eine Sammelgalerie hat keine eigenen Dateien, eine Standard-
 * Galerie keine Verweise. Überall dort, wo die Kundenansicht, Downloads,
 * Proofing oder Zählungen „die Dateien dieser Galerie“ lesen, wird dieser
 * Filter statt `{ galleryId }` benutzt.
 *
 * Achtung beim Einbauen: der Filter nutzt `OR`. In ein where, das schon
 * ein `OR` hat, gehört er in ein `AND: [...]`.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";

export function galleryFilesWhere(galleryId: string): Prisma.FileWhereInput {
  return {
    OR: [{ galleryId }, { collectionLinks: { some: { galleryId } } }],
  };
}

/** Datei `fileId` gehört (direkt oder als Verweis) zur Galerie. */
export function galleryFileWhere(galleryId: string, fileId: string): Prisma.FileWhereInput {
  return { id: fileId, ...galleryFilesWhere(galleryId) };
}

/**
 * What a visitor may see of a gallery's files: processed, not hidden by the
 * studio (status "hidden"), and not a guest upload that awaits approval or
 * was rejected (publicVisibility). Every route that reads or returns a file
 * for a visitor filters by this, on its own or through the two helpers below.
 */
export const VISITOR_VISIBLE = {
  status: "ready",
  publicVisibility: "visible",
} as const satisfies Prisma.FileWhereInput;

/** The files of a gallery (or collection) that its visitors may see. */
export function visitorFilesWhere(galleryId: string): Prisma.FileWhereInput {
  return { ...galleryFilesWhere(galleryId), ...VISITOR_VISIBLE };
}

/** File `fileId`, if visitors of this gallery (or collection) may see it. */
export function visitorFileWhere(galleryId: string, fileId: string): Prisma.FileWhereInput {
  return { id: fileId, ...visitorFilesWhere(galleryId) };
}

export const COLLECTION = "collection";

export function isCollection(g: { kind?: string | null } | null | undefined): boolean {
  return g?.kind === COLLECTION;
}

/**
 * Reihenfolge der Dateien einer Sammelgalerie (Link-sortIndex). Für
 * Standard-Galerien null – dort gilt File.sortIndex wie bisher.
 */
export async function collectionOrder(galleryId: string): Promise<Map<string, number> | null> {
  const links = await prisma.galleryFileLink.findMany({
    where: { galleryId },
    select: { fileId: true, sortIndex: true },
  });
  if (links.length === 0) return null;
  return new Map(links.map((l) => [l.fileId, l.sortIndex]));
}

/**
 * Sortiert Dateien einer Sammelgalerie nach Link-Reihenfolge; für
 * Standard-Galerien (order = null) unverändert.
 */
export function applyCollectionOrder<T extends { id: string }>(
  files: T[],
  order: Map<string, number> | null
): T[] {
  if (!order) return files;
  return [...files].sort(
    (a, b) => (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER)
  );
}
