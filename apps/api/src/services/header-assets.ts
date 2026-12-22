/**
 * Size limits and clean-up of the header assets of galleries and landing
 * pages (header image, logo, slideshow music). They are uploaded straight to
 * storage and have no row in the files table: a field of the gallery or page
 * names the key. What no field names was never used, or was replaced.
 */
import { config } from "../config.js";
import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { queueRedis } from "./queue.js";
import { deleteObject, headObject, listStoredVersions, type StoredVersion } from "./storage.js";
import { checkStorageLimit } from "./usage.js";

export type HeaderAssetKind = "logo" | "hero" | "audio";

const MIB = 1024 * 1024;

function maxBytes(kind: HeaderAssetKind): number {
  return (kind === "audio" ? 30 : 10) * MIB;
}

function tooLarge(kind: HeaderAssetKind) {
  return {
    error: "asset_too_large",
    message: `The file is too large (max ${maxBytes(kind) / MIB} MB).`,
  };
}

/** An object that no field has named for this long after its upload is
 *  deleted. checkHeaderAssets() stops accepting it an hour earlier, so it
 *  cannot come into use while it is being deleted. */
const UNUSED_MS = 24 * 60 * 60_000;
const LAST_USE_MS = UNUSED_MS - 60 * 60_000;

/** Per gallery or page: how many bytes may lie there unused, and how many
 *  may be signed for within ISSUE_WINDOW_S. The second limit is needed
 *  because an address counts for the first one only once something was
 *  uploaded to it. The window is longer than an address lives. */
const MAX_UNUSED_BYTES = 100 * MIB;
const ISSUE_WINDOW_S = 60 * 60;

const UPLOAD_LIMIT = {
  error: "asset_upload_limit",
  message:
    "Too much was uploaded here in a short time. Files that are not used are removed after a day. Please try again later.",
};

/** The keys below `prefix` that a gallery or page uses. All rows are asked,
 *  not only the owner of the prefix: a key found in any of them stays.
 *  A new column that holds asset keys has to be added here, otherwise its
 *  files are deleted after a day. */
async function keysInUse(prefix: string): Promise<Set<string | null>> {
  const startsWith = { startsWith: prefix };
  const [galleries, pages] = await Promise.all([
    prisma.gallery.findMany({
      where: {
        OR: [
          { heroUrl: startsWith },
          { eventLogoUrl: startsWith },
          { slideshowAudioUrl: startsWith },
        ],
      },
      select: { heroUrl: true, eventLogoUrl: true, slideshowAudioUrl: true },
    }),
    prisma.landingPage.findMany({
      where: { OR: [{ heroUrl: startsWith }, { eventLogoUrl: startsWith }] },
      select: { heroUrl: true, eventLogoUrl: true },
    }),
  ]);
  return new Set([
    ...galleries.flatMap((g) => [g.heroUrl, g.eventLogoUrl, g.slideshowAudioUrl]),
    ...pages.flatMap((p) => [p.heroUrl, p.eventLogoUrl]),
  ]);
}

/** Deletes unused objects of one gallery or page and returns the bytes that
 *  stay. If the listing or the references cannot be read, it throws before
 *  anything is deleted. */
async function cleanupUnused(prefix: string): Promise<{ total: number; unused: number }> {
  const stored: StoredVersion[] = [];
  for await (const page of listStoredVersions(prefix)) stored.push(...page);
  if (stored.length === 0) return { total: 0, unused: 0 };
  // After the listing: a key that came into use meanwhile is seen.
  const used = await keysInUse(prefix);
  // In use, but deleted by hand: its older versions are what can be restored.
  const hidden = new Set(
    stored.filter((o) => o.deleteMarker && !o.superseded).map((o) => o.key)
  );
  const cutoff = new Date(Date.now() - UNUSED_MS);
  let total = 0;
  let unused = 0;
  for (const o of stored) {
    const keep = used.has(o.key) && (!o.superseded || hidden.has(o.key));
    if (!keep && o.lastModified && o.lastModified < cutoff) {
      try {
        await deleteObject(o.key, o.versionId);
        continue;
      } catch (err) {
        logger.warn({ err, key: o.key }, "deleting an unused header asset failed");
      }
    }
    total += o.sizeBytes;
    if (!keep) unused += o.sizeBytes;
  }
  return { total, unused };
}

// Adds to the counter unless that exceeds the limit. Atomic, so parallel
// requests cannot all slip under it.
const ISSUE_SCRIPT = `
local n = redis.call('INCRBY', KEYS[1], ARGV[1])
if n == tonumber(ARGV[1]) then redis.call('EXPIRE', KEYS[1], ARGV[3]) end
if n > tonumber(ARGV[2]) then
  redis.call('DECRBY', KEYS[1], ARGV[1])
  return 0
end
return 1
`;

async function mayIssue(prefix: string, bytes: number): Promise<boolean> {
  const issued = await queueRedis().eval(
    ISSUE_SCRIPT,
    1,
    `lumio:header-assets:issued:${prefix}`,
    String(bytes),
    String(MAX_UNUSED_BYTES),
    String(ISSUE_WINDOW_S)
  );
  return Number(issued) === 1;
}

/** Before an upload address below `prefix` (the asset folder of one gallery
 *  or page) is handed out. The declared size is signed into the address, so
 *  storage accepts nothing else. */
export async function checkHeaderAssetUpload(
  tenantId: string,
  prefix: string,
  kind: HeaderAssetKind,
  contentLength: number
): Promise<{ status: 400 | 402 | 429; body: object } | null> {
  if (contentLength > maxBytes(kind)) return { status: 400, body: tooLarge(kind) };
  const stored = await cleanupUnused(prefix);
  if (stored.unused + contentLength > MAX_UNUSED_BYTES) {
    return { status: 429, body: UPLOAD_LIMIT };
  }
  if (config.BILLING_ENABLED) {
    // Header assets are not part of the summed usage, so they are added here.
    const check = await checkStorageLimit(tenantId, BigInt(stored.total + contentLength));
    if (!check.ok) return { status: 402, body: check };
  }
  if (!(await mayIssue(prefix, contentLength))) return { status: 429, body: UPLOAD_LIMIT };
  return null;
}

/** Before new keys are stored: each object must exist, be a recent upload and
 *  keep its limit. Values that do not change are not checked again. */
export async function checkHeaderAssets(
  assets: { kind: HeaderAssetKind; key?: string | null; current: string | null }[]
): Promise<{ error: string; message: string } | null> {
  for (const { kind, key, current } of assets) {
    if (!key || key === current) continue;
    const object = await headObject(key);
    const inUse = assets.some((a) => a.current === key);
    const expired =
      !inUse &&
      object?.lastModified &&
      object.lastModified.getTime() < Date.now() - LAST_USE_MS;
    if (!object || expired) {
      return {
        error: "asset_not_uploaded",
        message: "The file has not arrived in storage. Please upload it again.",
      };
    }
    if (object.sizeBytes > maxBytes(kind)) {
      if (!inUse) {
        await deleteObject(key).catch((err) =>
          logger.warn({ err, key }, "deleting an oversized header asset failed")
        );
      }
      return tooLarge(kind);
    }
  }
  return null;
}
