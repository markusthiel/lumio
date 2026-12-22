/**
 * Lumio API — limits of an upload link (maxFiles, maxBytesTotal)
 *
 * The counters on the link only know completed files. An upload that was
 * started, or that was rejected, takes up room as well: its address still
 * works, or its object is still stored. If those did not count, a link for
 * ten files could be used to store any number.
 *
 * So the rows of new uploads are created under a lock on the link, after
 * counting completed and open uploads together. An open upload gives its
 * room back
 *   - when it is completed: it moves to the counters,
 *   - when it has been idle for so long that its address is dead, as soon as
 *     somebody needs the room (releaseIdleLinkUploads) or by the periodic
 *     sweep. A guest who closed the page is not locked out for good.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";
import { releaseIdleLinkUploads } from "./stale-uploads.js";
import { openLinkUploads } from "./upload-verify.js";

type LockedLink = {
  maxFiles: number | null;
  maxBytesTotal: bigint | null;
  uploadCount: number;
  bytesUploaded: bigint;
};

type LimitError = "link_file_limit_reached" | "link_size_limit_reached";

/** Parallel starts on one link wait for each other; the defaults (2 s and
 *  5 s) would fail some of them on a busy server. */
const LOCK_WAIT = { maxWait: 15_000, timeout: 30_000 };

/** Creates the rows of new uploads if the link has room for all of them. */
export async function startLinkUploads(
  linkId: string,
  files: (Prisma.FileCreateManyInput & { sizeBytes: bigint })[]
): Promise<"ok" | "link_gone" | LimitError> {
  const addBytes = files.reduce((sum, f) => sum + f.sizeBytes, 0n);

  for (let attempt = 1; ; attempt++) {
    const result = await prisma.$transaction(async (tx) => {
      const [link] = await tx.$queryRaw<LockedLink[]>`
        SELECT "maxFiles", "maxBytesTotal", "uploadCount", "bytesUploaded"
        FROM upload_links WHERE id = ${linkId}::uuid FOR UPDATE`;
      if (!link) return "link_gone" as const;

      if (link.maxFiles !== null || link.maxBytesTotal !== null) {
        const open = await tx.file.aggregate({
          where: openLinkUploads(linkId),
          _count: { _all: true },
          _sum: { sizeBytes: true },
        });
        const openFiles = open._count._all;
        const openBytes = open._sum.sizeBytes ?? 0n;
        const overFiles =
          link.maxFiles === null
            ? 0
            : link.uploadCount + openFiles + files.length - link.maxFiles;
        const overBytes =
          link.maxBytesTotal === null
            ? 0n
            : link.bytesUploaded + openBytes + addBytes - link.maxBytesTotal;
        if (overFiles > 0 || overBytes > 0n) {
          return {
            error:
              overFiles > 0
                ? ("link_file_limit_reached" as const)
                : ("link_size_limit_reached" as const),
            missing: {
              files: Math.max(overFiles, 0),
              bytes: overBytes > 0n ? overBytes : 0n,
            },
            // Freeing every open upload would be enough.
            canHelp: overFiles <= openFiles && overBytes <= openBytes,
          };
        }
      }
      await tx.file.createMany({ data: files });
      return "ok" as const;
    }, LOCK_WAIT);

    if (typeof result === "string") return result;
    if (attempt > 1 || !result.canHelp) return result.error;
    await releaseIdleLinkUploads(linkId, result.missing);
  }
}
