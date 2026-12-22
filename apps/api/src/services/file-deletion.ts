/**
 * Lumio API — delete gallery files
 *
 * One path for every route that deletes single files (studio, studio bulk
 * action, Lightroom plug-in).
 *
 * A photo in a print order must keep its original: the order is printed from
 * it. The database refuses to delete such a row (print_order_items.fileId is
 * ON DELETE RESTRICT), but it knows nothing about storage. So the order is
 *
 *   1) lock the rows and look for print orders; if there are any, refuse the
 *      whole call,
 *   2) delete the rows. Should an order still get in between, this fails on
 *      the foreign key, which is the same refusal,
 *   3) only then delete the objects in storage.
 *
 * Nothing in Lumio sweeps the bucket for objects without a row. An object
 * that could not be removed in step 3 is therefore logged with its key
 * ("files.storage_orphaned"), so an operator can remove it; see "Identify
 * orphaned S3 objects" in docs/OPERATIONS.md.
 */
import { Prisma } from "@prisma/client";

import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { deleteObject, originalKeysOf } from "./storage.js";

export interface OrderedFile {
  id: string;
  filename: string;
}

export interface StoredFile {
  id: string;
  galleryId: string;
  storageKey: string;
  renditions: { storageKey: string }[];
}

export type DeleteFilesResult =
  | { ok: true; count: number }
  | { ok: false; ordered: OrderedFile[] };

/** Those of `fileIds` that are part of a print order. */
export async function findOrderedFiles(
  fileIds: string[],
  db: Prisma.TransactionClient = prisma
): Promise<OrderedFile[]> {
  const files = await db.file.findMany({
    where: { id: { in: fileIds }, printOrderItems: { some: {} } },
    select: { id: true, originalFilename: true },
    orderBy: { originalFilename: "asc" },
  });
  return files.map((f) => ({ id: f.id, filename: f.originalFilename }));
}

/** Body of the 409 answer for files that are part of a print order. */
export function fileHasPrintOrders(ordered: OrderedFile[]) {
  const names = ordered.slice(0, 5).map((f) => f.filename);
  const more = ordered.length - names.length;
  return {
    error: "file_has_print_orders",
    message:
      "Part of a print order, so the original has to be kept: " +
      names.join(", ") +
      (more > 0 ? ` and ${more} more` : ""),
    files: ordered,
  };
}

/** Deletes the files, or none of them if one is part of a print order. The
 *  caller has checked access to them. */
export async function deleteFiles(files: StoredFile[]): Promise<DeleteFilesResult> {
  const ids = files.map((f) => f.id);
  let result: DeleteFilesResult;
  try {
    result = await prisma.$transaction(async (tx): Promise<DeleteFilesResult> => {
      // Sorted, like lockOrderableFiles() in services/print/orders.ts, so a
      // bulk delete and an order cannot block each other.
      await tx.$queryRaw`
        SELECT 1 FROM "files" WHERE "id" = ANY(${ids}::uuid[]) ORDER BY "id" FOR UPDATE`;
      const ordered = await findOrderedFiles(ids, tx);
      if (ordered.length > 0) return { ok: false, ordered };
      const { count } = await tx.file.deleteMany({ where: { id: { in: ids } } });
      return { ok: true, count };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2003") {
      const ordered = await findOrderedFiles(ids);
      if (ordered.length > 0) return { ok: false, ordered };
    }
    throw err;
  }
  if (!result.ok) return result;

  await deleteFileObjects(files);
  return result;
}

/** Removes originals and renditions from storage. Call it only after the
 *  database no longer needs them. Never throws: whatever could not be
 *  removed is logged with its key. */
export async function deleteFileObjects(files: StoredFile[]): Promise<void> {
  for (const file of files) {
    const failed: string[] = [];
    const errors: string[] = [];
    const keys = [
      // Also the final key, if the original was moved there meanwhile.
      ...originalKeysOf(file.storageKey),
      ...file.renditions.map((r) => r.storageKey),
    ];
    for (const key of keys) {
      // Empty when the upload stopped before its key was set.
      if (!key) continue;
      try {
        await deleteObject(key);
      } catch (err) {
        failed.push(key);
        errors.push(String(err));
      }
    }
    if (failed.length > 0) {
      logger.warn(
        { galleryId: file.galleryId, fileId: file.id, storageKeys: failed, errors },
        "files.storage_orphaned"
      );
    }
  }
}
