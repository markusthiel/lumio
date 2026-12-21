/**
 * Lumio API — check an upload against its declared size
 *
 * The client declares each file's size at /uploads/init, and the per-file
 * limit, the storage quota and the upload-link counters are all checked
 * against that number. A single presigned PUT pins Content-Length, but
 * multipart part URLs carry no size limit, so a client could declare 10 MB
 * and upload far more. The worker corrects files.sizeBytes after the fact
 * (reconcile_original_size), but only after it has downloaded the whole
 * object to its temp disk.
 *
 * So /uploads/complete compares the stored object with the declaration
 * before anything is queued, and rejects the file if they differ. This also
 * catches a multipart upload assembled from fewer parts than it should have.
 */
import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { publish } from "./events.js";
import { deleteObject, headObject, type StoredObjectInfo } from "./storage.js";

export type UploadSizeCheck =
  | { ok: true; versionId?: string }
  | {
      ok: false;
      /** Also stored as files.errorMessage. */
      error: "upload_missing" | "size_mismatch";
      actualBytes: bigint | null;
      versionId?: string;
    };

export type UploadRejection =
  | Extract<UploadSizeCheck, { ok: false }>
  | {
      ok: false;
      /** The file is fine, but the upload link has no room left for it. */
      error: "link_file_limit_reached" | "link_size_limit_reached";
      actualBytes: bigint;
      versionId?: string;
    };

/** Compares what is stored under `storageKey` with the declared size.
 *  S3 errors other than "not found" are thrown, so the caller answers 500
 *  and the file stays "uploading" for the client to retry. */
export async function checkUploadedSize(
  storageKey: string,
  declaredBytes: bigint,
  head: (key: string) => Promise<StoredObjectInfo | null> = headObject
): Promise<UploadSizeCheck> {
  const stored = await head(storageKey);
  if (!stored) {
    return { ok: false, error: "upload_missing", actualBytes: null };
  }
  if (stored.sizeBytes !== declaredBytes) {
    return {
      ok: false,
      error: "size_mismatch",
      actualBytes: stored.sizeBytes,
      versionId: stored.versionId,
    };
  }
  return { ok: true, versionId: stored.versionId };
}

/** Marks the file failed, removes what was stored (that exact version, so
 *  a versioned bucket does not keep it behind a delete marker) and tells
 *  the browser. */
export async function rejectUpload(
  file: { id: string; galleryId: string; storageKey: string; sizeBytes: bigint },
  rejection: UploadRejection
): Promise<void> {
  logger.warn(
    {
      fileId: file.id,
      galleryId: file.galleryId,
      declaredBytes: Number(file.sizeBytes),
      actualBytes:
        rejection.actualBytes === null ? null : Number(rejection.actualBytes),
      error: rejection.error,
    },
    rejection.error === "upload_missing" || rejection.error === "size_mismatch"
      ? "upload rejected: stored object does not match the declared size"
      : "upload rejected: upload link has no room left"
  );
  await prisma.file.update({
    where: { id: file.id },
    data: { status: "failed", errorMessage: rejection.error },
  });
  if (rejection.actualBytes !== null) {
    await deleteObject(file.storageKey, rejection.versionId).catch((err) => {
      logger.warn({ err, fileId: file.id }, "deleting a rejected upload failed");
    });
  }
  publish(file.galleryId, {
    type: "file.status",
    fileId: file.id,
    status: "failed",
  });
}
