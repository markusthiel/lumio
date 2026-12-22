/**
 * Lumio API — clean up uploads that were never completed
 *
 * /uploads/init (studio and upload links) creates a files row with
 * status "uploading" and hands out presigned URLs; only /uploads/complete
 * moves the row on. A client that never calls complete leaves the row, and
 * whatever it uploaded (a whole object or the parts of an unfinished
 * multipart upload), behind for good. The row also counts against the
 * tenant's storage quota (computeStorageBytes sums every row) and against
 * the limits of its upload link (services/upload-link-limits.ts).
 *
 * Run by the periodic sweeper. For each upload without activity for longer
 * than the cutoff:
 *
 *   1) Probe storage (read only): HEAD the key and list its open multipart
 *      uploads. If storage cannot be reached, the row stays, so nothing is
 *      forgotten while its storage cannot be cleaned; after a few such
 *      errors in a row the run stops instead of logging the whole backlog.
 *   2) Delete the row, conditionally: id, still "uploading", still without
 *      activity. Only when exactly this row was deleted does the job own the
 *      file. A complete call that got there first has moved the row on, so
 *      the delete matches nothing and storage is left alone. A complete call
 *      that read "uploading" earlier fails at its own update by id (the row
 *      is gone), so its client gets an error and never a success for an
 *      object that is about to be removed. This needs no change to the
 *      complete routes.
 *   3) Clean storage, best effort: abort open multipart uploads of the key,
 *      then delete the object that is there now (exact version, like
 *      rejectUpload, so a versioned bucket does not keep it behind a delete
 *      marker). The two steps are independent; whatever fails is logged
 *      once as orphaned, with everything an operator needs to remove it.
 *
 * The row goes first because the reverse order is the dangerous one:
 * removing storage first and the row second deletes a real upload whenever
 * complete wins in between. With the row first, the worst case is an
 * orphaned object nobody refers to.
 */
import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { publish } from "./events.js";
import {
  abortMultipartUploadsForKey,
  deleteObject,
  finalKeyOf,
  headObject,
  isUnsupported,
  INCOMING_PREFIX,
  listStoredVersions,
  listMultipartUploadIds,
  MULTIPART_THRESHOLD,
  PRESIGN_PUT_TTL,
} from "./storage.js";
import { openLinkUploads, refusedUploads } from "./upload-verify.js";

/** Uploads still "uploading" without activity for this long are given up.
 *  Activity is the row's updatedAt: init sets it, and both resign routes
 *  (studio and upload link) touch it each time they hand out fresh URLs.
 *  The frontend initialises a whole batch up front and then works through
 *  it; on a slow line a large batch of videos can take days, and the tail
 *  of it must not be swept while the client is still busy. Seven days
 *  is far beyond any batch that is still making progress.
 *  The rows still count against the tenant's storage quota in the
 *  meantime (computeStorageBytes sums every row, checkStorageLimit runs
 *  at init when billing is enabled), so the wait cannot be used to go
 *  beyond the quota. Without billing (self-hosted) there is no quota; on
 *  an upload link without limits, how many rows a link holder can open in
 *  that time is bounded only by this cutoff. */
export const STALE_UPLOAD_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** An upload address is dead after this long: its lifetime, and as much
 *  again for a slow transfer that began just before it expired. */
export const UPLOAD_ADDRESS_DEAD_MS = 2 * PRESIGN_PUT_TTL * 1000;

/** Rows per query, and queries per run: at most 1000 files per sweeper
 *  run, so a large backlog is worked off over several runs instead of
 *  holding up the sweeper. */
export const STALE_UPLOAD_BATCH = 100;
export const STALE_UPLOAD_MAX_BATCHES = 10;

/** Storage errors in a row after which the run stops: storage is down or
 *  misconfigured, and the next run (6 hours later) tries again. */
export const STALE_UPLOAD_MAX_STORAGE_ERRORS = 3;

export interface StaleUploadCleanupResult {
  /** Rows removed (their storage cleaned, or logged as orphaned). */
  removed: number;
  /** Files left for a later run after an error; their rows are untouched. */
  failed: number;
  /** Files completed (or otherwise moved on) before the row delete. */
  skipped: number;
  /** Of the removed files, those whose storage could not be fully cleaned. */
  orphaned: number;
}

type StaleFile = {
  id: string;
  galleryId: string;
  storageKey: string;
  sizeBytes: bigint;
  gallery: { tenantId: string };
};

type RunState = {
  /** The store cannot list multipart uploads: clean single-PUT objects only. */
  multipartUnsupported: boolean;
  consecutiveStorageErrors: number;
};

type Outcome = "removed" | "orphaned" | "failed" | "skipped" | "storage_error";

export async function cleanupStaleUploads(
  now: Date = new Date(),
  limits: { batchSize?: number; maxBatches?: number } = {}
): Promise<StaleUploadCleanupResult> {
  const batchSize = limits.batchSize ?? STALE_UPLOAD_BATCH;
  const maxBatches = limits.maxBatches ?? STALE_UPLOAD_MAX_BATCHES;
  const cutoff = new Date(now.getTime() - STALE_UPLOAD_AGE_MS);
  const result: StaleUploadCleanupResult = { removed: 0, failed: 0, skipped: 0, orphaned: 0 };
  const state: RunState = { multipartUnsupported: false, consecutiveStorageErrors: 0 };
  // Rows of files that failed stay; keep them out of the following batches
  // so one broken file is tried once per run.
  const failedIds: string[] = [];

  try {
    run: for (let batch = 0; batch < maxBatches; batch++) {
      const files: StaleFile[] = await prisma.file.findMany({
        where: {
          status: "uploading",
          updatedAt: { lt: cutoff },
          ...(failedIds.length > 0 ? { id: { notIn: failedIds } } : {}),
        },
        select: {
          id: true,
          galleryId: true,
          storageKey: true,
          sizeBytes: true,
          gallery: { select: { tenantId: true } },
        },
        orderBy: { updatedAt: "asc" },
        take: batchSize,
      });
      for (const file of files) {
        const outcome = await cleanupOne(file, cutoff, state);
        if (outcome === "storage_error" || outcome === "failed") {
          result.failed++;
          failedIds.push(file.id);
        } else if (outcome === "orphaned") {
          result.removed++;
          result.orphaned++;
        } else {
          result[outcome]++;
        }
        if (state.consecutiveStorageErrors >= STALE_UPLOAD_MAX_STORAGE_ERRORS) {
          logger.warn(
            { errors: state.consecutiveStorageErrors },
            "sweeper.stale_uploads.storage_unavailable"
          );
          break run;
        }
      }
      if (files.length < batchSize) break;
    }
  } catch (err) {
    logger.warn({ err }, "sweeper.stale_uploads.failed");
  }

  if (result.removed + result.failed + result.skipped > 0) {
    logger.info(result, "sweeper.stale_uploads.done");
  }
  return result;
}

async function cleanupOne(file: StaleFile, cutoff: Date, state: RunState): Promise<Outcome> {
  const key = file.storageKey;

  // 1) Probe. An empty key means init stopped before it set the key:
  //    nothing can have been uploaded.
  if (key) {
    try {
      await headObject(key);
      if (!state.multipartUnsupported) {
        try {
          await listMultipartUploadIds(key);
        } catch (err) {
          if (!isUnsupported(err)) throw err;
          state.multipartUnsupported = true;
          logger.warn(
            { err },
            "sweeper.stale_uploads.multipart_unsupported"
          );
        }
      }
      state.consecutiveStorageErrors = 0;
    } catch (err) {
      state.consecutiveStorageErrors++;
      logger.warn({ err, fileId: file.id }, "sweeper.stale_uploads.storage_error");
      return "storage_error";
    }
  }

  // A file this large was uploaded in parts. If the store cannot list
  // them, they cannot be aborted, and the row is the only pointer to the
  // key: keep it rather than forget where the parts are.
  if (key && state.multipartUnsupported && file.sizeBytes > BigInt(MULTIPART_THRESHOLD)) {
    return "failed";
  }

  // 2) Take the row. Only a delete that hits exactly this row, still
  //    uploading and still idle, makes the file ours.
  let deleted: number;
  try {
    const res = await prisma.file.deleteMany({
      where: { id: file.id, status: "uploading", updatedAt: { lt: cutoff } },
    });
    deleted = res.count;
  } catch (err) {
    logger.warn({ err, fileId: file.id }, "sweeper.stale_uploads.file_failed");
    return "failed";
  }
  if (deleted !== 1) return "skipped";

  // 3) Clean storage. Abort first, then look at what is stored: a
  //    multipart upload that a racing complete finished just now is an
  //    object by then, and is deleted with the rest.
  const orphaned: string[] = [];
  const errors: string[] = [];
  if (key) {
    if (!state.multipartUnsupported) {
      try {
        await abortMultipartUploadsForKey(key);
      } catch (err) {
        orphaned.push("multipart_parts");
        errors.push(String(err));
      }
    }
    try {
      const stored = await headObject(key);
      if (stored) await deleteObject(key, stored.versionId);
    } catch (err) {
      orphaned.push("object");
      errors.push(String(err));
    }
  }

  // A studio tab that still shows the file drops its tile.
  publish(file.galleryId, { type: "file.deleted", fileId: file.id });

  if (orphaned.length > 0) {
    logger.warn(
      {
        tenantId: file.gallery.tenantId,
        galleryId: file.galleryId,
        fileId: file.id,
        storageKey: key,
        orphaned,
        errors,
      },
      "sweeper.stale_uploads.orphaned"
    );
    return "orphaned";
  }
  return "removed";
}

/** Cleans the storage of a refused upload whose address is dead, and stops
 *  charging the file: the row stays, so that the studio sees the failure,
 *  but with size 0. On a storage error nothing changes. */
async function releaseRejected(
  file: { id: string; storageKey: string },
  cutoff: Date
): Promise<boolean> {
  try {
    if (file.storageKey) {
      await abortMultipartUploadsForKey(file.storageKey).catch((err) => {
        // The bucket's lifecycle rule removes the parts then.
        if (!isUnsupported(err)) throw err;
      });
      const stored = await headObject(file.storageKey);
      if (stored) await deleteObject(file.storageKey, stored.versionId);
    }
    const released = await prisma.file.updateMany({
      where: { ...refusedUploads, id: file.id, updatedAt: { lt: cutoff } },
      data: { sizeBytes: 0n },
    });
    return released.count > 0;
  } catch (err) {
    logger.warn({ err, fileId: file.id }, "sweeper.rejected_uploads.file_failed");
    return false;
  }
}

/** Releases refused uploads of all studios. */
export async function releaseRejectedUploads(now: Date = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - UPLOAD_ADDRESS_DEAD_MS);
  const failedIds: string[] = [];
  let released = 0;
  try {
    for (let batch = 0; batch < STALE_UPLOAD_MAX_BATCHES; batch++) {
      const files = await prisma.file.findMany({
        where: {
          ...refusedUploads,
          updatedAt: { lt: cutoff },
          ...(failedIds.length > 0 ? { id: { notIn: failedIds } } : {}),
        },
        select: { id: true, storageKey: true },
        orderBy: { updatedAt: "asc" },
        take: STALE_UPLOAD_BATCH,
      });
      for (const file of files) {
        if (await releaseRejected(file, cutoff)) released++;
        else failedIds.push(file.id);
        // Storage is down or misconfigured; the next run tries again.
        if (failedIds.length >= STALE_UPLOAD_MAX_STORAGE_ERRORS) return;
      }
      if (files.length < STALE_UPLOAD_BATCH) break;
    }
  } catch (err) {
    logger.warn({ err }, "sweeper.rejected_uploads.failed");
  } finally {
    if (released > 0) logger.info({ released }, "sweeper.rejected_uploads.done");
  }
}

/** Makes room on an upload link: gives up its open uploads whose address is
 *  dead, oldest first, until the missing files and bytes are free. */
export async function releaseIdleLinkUploads(
  linkId: string,
  missing: { files: number; bytes: bigint },
  now: Date = new Date()
): Promise<void> {
  const cutoff = new Date(now.getTime() - UPLOAD_ADDRESS_DEAD_MS);
  const files = await prisma.file.findMany({
    where: { ...openLinkUploads(linkId), updatedAt: { lt: cutoff } },
    select: {
      id: true,
      galleryId: true,
      storageKey: true,
      sizeBytes: true,
      status: true,
      gallery: { select: { tenantId: true } },
    },
    orderBy: { updatedAt: "asc" },
    take: STALE_UPLOAD_BATCH,
  });
  const state: RunState = { multipartUnsupported: false, consecutiveStorageErrors: 0 };
  let needFiles = missing.files;
  let needBytes = missing.bytes;
  for (const file of files) {
    if (needFiles <= 0 && needBytes <= 0n) return;
    if (state.consecutiveStorageErrors >= STALE_UPLOAD_MAX_STORAGE_ERRORS) return;
    const freed =
      file.status === "uploading"
        ? ["removed", "orphaned"].includes(await cleanupOne(file, cutoff, state))
        : await releaseRejected(file, cutoff);
    if (!freed) continue;
    needFiles--;
    needBytes -= file.sizeBytes;
  }
}

/**
 * Removes objects under the incoming prefix that belong to no upload. An
 * address keeps working until it expires, so after an upload was completed,
 * rejected or deleted its client can store the object once more. Nothing
 * serves such an object, it only takes up space. Of an object still in use,
 * older versions go.
 *
 * The incoming object of a moved file that is still "processing" stays, too:
 * resumePendingUploads() (upload-finalize.ts) finds a file whose job was
 * never queued by it, and removes it then.
 */
export async function cleanupIncomingLeftovers(now: Date = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - UPLOAD_ADDRESS_DEAD_MS);
  let removed = 0;
  let failed = 0;
  try {
    for await (const page of listStoredVersions(INCOMING_PREFIX)) {
      const old = page.filter((o) => o.lastModified && o.lastModified < cutoff);
      if (old.length === 0) continue;
      const used = await prisma.file.findMany({
        where: {
          storageKey: { in: [...new Set(old.map((o) => o.key))] },
          publicVisibility: { not: "rejected" },
        },
        select: { storageKey: true },
      });
      const usedKeys = new Set(used.map((f) => f.storageKey));
      const processing = await prisma.file.findMany({
        where: {
          storageKey: { in: [...new Set(old.map((o) => finalKeyOf(o.key)))] },
          publicVisibility: { not: "rejected" },
          status: "processing",
        },
        select: { storageKey: true },
      });
      const processingKeys = new Set(processing.map((f) => f.storageKey));
      for (const o of old) {
        if (usedKeys.has(o.key) && !o.superseded) continue;
        if (processingKeys.has(finalKeyOf(o.key))) continue;
        try {
          await deleteObject(o.key, o.versionId);
          removed++;
        } catch (err) {
          failed++;
          logger.warn({ err, storageKey: o.key }, "sweeper.incoming_leftovers.delete_failed");
        }
      }
    }
  } catch (err) {
    logger.warn({ err }, "sweeper.incoming_leftovers.failed");
  }
  if (removed + failed > 0) {
    logger.info({ removed, failed }, "sweeper.incoming_leftovers.done");
  }
}
