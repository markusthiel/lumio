/**
 * Lumio API — from a completed upload to an original nobody can replace
 *
 * A presigned PUT works until it expires, also after /uploads/complete has
 * checked the object. If clients wrote to the key the original is served
 * from, they could swap the file after the check, and after the studio has
 * approved it. So a single PUT goes to an incoming key (services/storage.ts),
 * and this module copies exactly the checked object (by ETag) to the final
 * key before the worker gets to see it.
 *
 * Multipart uploads go to the final key directly. Only the API can complete
 * them, and that ends the upload: the part addresses are dead from then on.
 *
 * files.storageKey always names where the file is: the incoming key until
 * the copy is done, the final key afterwards. A row past "uploading" that
 * still has an incoming key is therefore a copy that has to be finished.
 * The request waits for the copy (at most MULTIPART_THRESHOLD); if it fails
 * or the process stops, resumePendingUploads() picks the row up.
 *
 * From the final key a file never goes back: the client can still write to
 * the incoming one. The incoming object is deleted last, after the worker's
 * job is queued. If queueing fails or the process stops before it, that
 * object is what requeueMovedUploads() recognises the file by; its content no
 * longer matters.
 */
import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { publish } from "./events.js";
import { enqueue, Queues } from "./queue.js";
import {
  abortMultipartUpload,
  completeMultipartUpload,
  copyObject,
  deleteObject,
  finalKeyOf,
  incomingKey,
  INCOMING_PREFIX,
  isIncomingKey,
  listStoredVersions,
  MULTIPART_THRESHOLD,
} from "./storage.js";
import { checkUploadedSize, rejectUpload } from "./upload-verify.js";

export interface CompletedUpload {
  id: string;
  galleryId: string;
  tenantId: string;
  storageKey: string;
  sizeBytes: bigint;
  kind: string;
}

/** A copy that began this long ago is no longer running. */
const ABANDONED_MS = 10 * 60_000;
const RESUME_INTERVAL_MS = 5 * 60_000;
const RESUME_BATCH = 50;

/** How often a source that keeps changing is checked and copied again. */
const MAX_COPY_ATTEMPTS = 3;

/** Assembles a multipart upload. Returns false if the store refused; the
 *  file is failed then. */
export async function assembleUpload(
  file: Pick<CompletedUpload, "id" | "galleryId" | "storageKey">,
  uploadId: string,
  parts: { partNumber: number; eTag: string }[]
): Promise<boolean> {
  try {
    await completeMultipartUpload({
      key: file.storageKey,
      uploadId,
      parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.eTag })),
    });
    return true;
  } catch (err) {
    // Assembled by an earlier or parallel request: the size check that
    // follows finds the object, or finds that there is none.
    if ((err as { name?: string }).name === "NoSuchUpload") return true;
    logger.warn({ err, fileId: file.id }, "multipart complete failed");
    const failed = await prisma.file.updateMany({
      where: { id: file.id, status: "uploading" },
      data: { status: "failed", errorMessage: "multipart_complete_failed" },
    });
    if (failed.count > 0) {
      await abortMultipartUpload({ key: file.storageKey, uploadId });
      publish(file.galleryId, { type: "file.status", fileId: file.id, status: "failed" });
    }
    return false;
  }
}

/** Single PUTs started before incoming keys existed were given an address
 *  for the final key. Moves such an object to an incoming key whose final key
 *  differs from the one handed out, and returns the key to go on with. */
export async function takeOverDirectUpload(
  file: CompletedUpload,
  checked: { eTag?: string; versionId?: string }
): Promise<string> {
  const from = file.storageKey;
  if (isIncomingKey(from) || file.sizeBytes > BigInt(MULTIPART_THRESHOLD)) return from;
  const slash = from.lastIndexOf("/");
  const to = incomingKey(`${from.slice(0, slash)}/checked${from.slice(slash)}`);
  await copyObject({ from, to, eTag: checked.eTag });
  const moved = await prisma.file.updateMany({
    where: { id: file.id, storageKey: from, status: "uploading" },
    data: { storageKey: to },
  });
  if (moved.count > 0) await deleteObject(from, checked.versionId).catch(logLeftover(file.id));
  return to;
}

/** Hands a completed file (already claimed, no longer "uploading") on to
 *  the worker, after moving it to its final key if it is not there yet. */
export async function startProcessing(file: CompletedUpload): Promise<void> {
  await (isIncomingKey(file.storageKey) ? finalizeUpload(file) : enqueueProcessing(file));
}

/** Copies the object to its final key, switches the row over, queues the
 *  worker and deletes the source. Never throws: resumePendingUploads() goes
 *  on where an error stopped it. */
export async function finalizeUpload(file: CompletedUpload): Promise<void> {
  try {
    await moveToFinalKey(file);
  } catch (err) {
    logger.error(
      { err, fileId: file.id, galleryId: file.galleryId, storageKey: file.storageKey },
      "moving an upload to its final key failed, will be tried again"
    );
  }
}

async function moveToFinalKey(file: CompletedUpload): Promise<void> {
  const from = file.storageKey;
  const to = finalKeyOf(from);

  for (let attempt = 1; ; attempt++) {
    const checked = await checkUploadedSize(from, file.sizeBytes);
    // Another run may have finished (and removed the source) meanwhile;
    // what is stored under the incoming key now is then none of the file's.
    const row = await prisma.file.findUnique({
      where: { id: file.id },
      select: { storageKey: true, status: true },
    });
    if (row?.storageKey !== from) return;
    if (!checked.ok) {
      await rejectUpload(file, checked, row.status);
      return;
    }

    let copy: { versionId?: string };
    try {
      copy = await copyObject({
        from,
        to,
        eTag: checked.eTag,
      });
    } catch (err) {
      // Replaced or removed since the check: look at it again.
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if ((status === 412 || status === 404) && attempt < MAX_COPY_ATTEMPTS) continue;
      throw err;
    }

    const moved = await prisma.file.updateMany({
      where: { id: file.id, storageKey: from, publicVisibility: { not: "rejected" } },
      data: { storageKey: to },
    });
    if (moved.count === 0) {
      // Deleted or rejected during the copy: nothing refers to it, unless a
      // parallel run got there first.
      const now = await prisma.file.findUnique({
        where: { id: file.id },
        select: { storageKey: true },
      });
      if (now?.storageKey !== to) await deleteObject(to, copy.versionId);
      return;
    }
    try {
      await enqueueProcessing(file);
    } catch (err) {
      // The job may have arrived all the same. The row stays as it is.
      logger.error(
        { err, fileId: file.id, galleryId: file.galleryId, storageKey: to },
        "an upload is at its final key but its processing could not be queued, will be queued again"
      );
      return;
    }
    await deleteObject(from, checked.versionId).catch(logLeftover(file.id));
    return;
  }
}

/** Not a problem: the sweep of incoming objects removes it. */
const logLeftover = (fileId: string) => (err: unknown) =>
  logger.warn({ err, fileId }, "removing an incoming object failed");

export async function enqueueProcessing(
  file: Pick<CompletedUpload, "id" | "galleryId" | "tenantId" | "kind">
): Promise<void> {
  await enqueue(file.kind === "video" ? Queues.VIDEO_PROCESSING : Queues.FILE_PROCESSING, {
    type:
      file.kind === "video"
        ? "process_video"
        : file.kind === "raw"
        ? "process_raw"
        : file.kind === "pdf"
        ? "process_pdf"
        : "process_file",
    fileId: file.id,
    tenantId: file.tenantId,
    galleryId: file.galleryId,
  });
}

/** Finishes copies whose process stopped or whose storage failed, and queues
 *  moved files the worker was never told about. */
export async function resumePendingUploads(): Promise<void> {
  await resumeCopies();
  await requeueMovedUploads();
}

async function resumeCopies(): Promise<void> {
  try {
    const rows = await prisma.file.findMany({
      where: {
        storageKey: { startsWith: INCOMING_PREFIX },
        status: { notIn: ["uploading", "failed"] },
        publicVisibility: { not: "rejected" },
        updatedAt: { lt: new Date(Date.now() - ABANDONED_MS) },
      },
      select: {
        id: true,
        galleryId: true,
        storageKey: true,
        sizeBytes: true,
        kind: true,
        updatedAt: true,
        gallery: { select: { tenantId: true } },
      },
      orderBy: { updatedAt: "asc" },
      take: RESUME_BATCH,
    });
    for (const { gallery, updatedAt, ...row } of rows) {
      // Several API instances run this: only one takes the row.
      const taken = await prisma.file.updateMany({
        where: { id: row.id, storageKey: row.storageKey, updatedAt },
        data: { updatedAt: new Date() },
      });
      if (taken.count === 0) continue;
      await finalizeUpload({ ...row, tenantId: gallery.tenantId });
    }
  } catch (err) {
    logger.warn({ err }, "resuming pending uploads failed");
  }
}

/** Queues files that are at their final key and still "processing" while
 *  their incoming object is there: queueing failed, or the process stopped
 *  before it. A file that waits long for the worker looks the same if its
 *  client has used the upload address again; a second job for it only
 *  renders the same original once more. Nothing is copied here. */
async function requeueMovedUploads(): Promise<void> {
  try {
    for await (const page of listStoredVersions(INCOMING_PREFIX)) {
      const rows = await prisma.file.findMany({
        where: {
          storageKey: { in: [...new Set(page.map((o) => finalKeyOf(o.key)))] },
          status: "processing",
          publicVisibility: { not: "rejected" },
          updatedAt: { lt: new Date(Date.now() - ABANDONED_MS) },
        },
        select: {
          id: true,
          galleryId: true,
          storageKey: true,
          kind: true,
          updatedAt: true,
          gallery: { select: { tenantId: true } },
        },
      });
      for (const { gallery, updatedAt, ...row } of rows) {
        const taken = await prisma.file.updateMany({
          where: { id: row.id, storageKey: row.storageKey, status: "processing", updatedAt },
          data: { updatedAt: new Date() },
        });
        if (taken.count === 0) continue;
        await enqueueProcessing({ ...row, tenantId: gallery.tenantId });
        for (const o of page.filter((o) => finalKeyOf(o.key) === row.storageKey)) {
          await deleteObject(o.key, o.versionId).catch(logLeftover(row.id));
        }
      }
    }
  } catch (err) {
    logger.warn({ err }, "queueing moved uploads again failed");
  }
}

let _interval: NodeJS.Timeout | null = null;

export function startUploadFinalizer(): void {
  if (_interval) return;
  let running = false;
  _interval = setInterval(() => {
    if (running) return;
    running = true;
    void resumePendingUploads().finally(() => {
      running = false;
    });
  }, RESUME_INTERVAL_MS);
}

export function stopUploadFinalizer(): void {
  if (_interval) clearInterval(_interval);
  _interval = null;
}
