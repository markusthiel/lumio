/**
 * Lumio API — check an upload against its declared size
 *
 * The client declares each file's size at /uploads/init, and the per-file
 * limit, the storage quota and the upload-link counters are all checked
 * against that number. The upload addresses pin the length of the object or
 * of each part, but that holds only as far as the store enforces it, and a
 * multipart upload can be assembled from fewer parts than it should have.
 * The worker corrects files.sizeBytes after the fact
 * (reconcile_original_size), but only after it has downloaded the whole
 * object to its temp disk.
 *
 * So /uploads/complete compares the stored object with the declaration
 * before anything is queued, and rejects the file if they differ.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { publish } from "./events.js";
import { deleteObject, headObject, type StoredObjectInfo } from "./storage.js";

export type UploadSizeCheck =
  | { ok: true; versionId?: string; eTag?: string }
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

/** files.errorMessage of uploads that were refused at completion. Their
 *  object is deleted, unlike that of files that failed in the worker. */
const REFUSED_UPLOAD_ERRORS = [
  "upload_missing",
  "size_mismatch",
  "link_file_limit_reached",
  "link_size_limit_reached",
  "multipart_complete_failed",
];

/** Refused uploads that are still charged. The upload address outlives the
 *  refusal, so an object can be stored again until it expires; after that
 *  releaseRejectedUploads() (stale-uploads.ts) cleans up and sets
 *  sizeBytes to 0. */
export const refusedUploads: Prisma.FileWhereInput = {
  status: "failed",
  errorMessage: { in: REFUSED_UPLOAD_ERRORS },
  sizeBytes: { gt: 0n },
};

/** Files of an upload link that take up room without being in its counters. */
export function openLinkUploads(linkId: string): Prisma.FileWhereInput {
  return { uploadLinkId: linkId, OR: [{ status: "uploading" }, refusedUploads] };
}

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
  return {
    ok: true,
    versionId: stored.versionId,
    eTag: stored.eTag,
  };
}

/** Marks the file failed, removes what was stored (that exact version, so
 *  a versioned bucket does not keep it behind a delete marker) and tells
 *  the browser. Only while the file still has the given status: returns
 *  false, and changes nothing, if a parallel request has moved it on. */
export async function rejectUpload(
  file: { id: string; galleryId: string; storageKey: string; sizeBytes: bigint },
  rejection: UploadRejection,
  fromStatus = "uploading"
): Promise<boolean> {
  const rejected = await prisma.file.updateMany({
    where: { id: file.id, status: fromStatus },
    data: { status: "failed", errorMessage: rejection.error },
  });
  if (rejected.count === 0) return false;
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
  return true;
}
