/**
 * Lumio API — storage prefix cleanup jobs
 *
 * Deleting a tenant or a gallery removes its DB rows by cascade, but the
 * objects in the bucket stay unless the whole storage prefix is wiped.
 * The worker does that (apps/worker/tasks/cleanup_storage.py):
 *
 *   cleanup_tenant  → t/<tenantId>/
 *   cleanup_gallery → t/<tenantId>/g/<galleryId>/,
 *                     t/<tenantId>/downloads/<galleryId>/,
 *                     t/<tenantId>/galleries/<galleryId>/
 *
 * The job carries only ids, nothing that depends on DB rows, so it can be
 * queued before the cascade; the worker waits until the row is gone and
 * never deletes objects of a tenant/gallery that still exists. Ids are checked to be UUIDs here (and again
 * in the worker): an empty or malformed id would widen the prefix.
 *
 * Queue failures are thrown to the caller on purpose: a deletion must not
 * be reported as complete while its storage was never scheduled for
 * removal. The shared Redis client queues commands offline and retries
 * forever, so with Redis down an enqueue would never settle; it is given
 * up after CLEANUP_ENQUEUE_TIMEOUT_MS instead. The command may still reach
 * Redis later: that is harmless, because the worker deletes nothing while
 * the tenant/gallery row still exists.
 */
import { enqueue, Queues } from "./queue.js";
import { ZIP_LINK_MAX_TTL_SECONDS } from "./zip-link-ttl.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How long a cleanup enqueue may take before it counts as failed. */
export const CLEANUP_ENQUEUE_TIMEOUT_MS = 5_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`storage cleanup enqueue timed out after ${ms} ms`)),
      ms
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function assertUuid(value: unknown, what: string): asserts value is string {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new Error(`refusing storage cleanup: invalid ${what} id`);
  }
}

/** The storage prefix cleanup_tenant removes. */
export function tenantStoragePrefix(tenantId: string): string {
  assertUuid(tenantId, "tenant");
  return `t/${tenantId}/`;
}

/** Queue removal of the tenant's whole storage prefix t/<tenantId>/. */
export async function enqueueTenantStorageCleanup(tenantId: string): Promise<void> {
  assertUuid(tenantId, "tenant");
  await withTimeout(
    enqueue(Queues.CLEANUP, { type: "cleanup_tenant", tenantId }),
    CLEANUP_ENQUEUE_TIMEOUT_MS
  );
}

/** Queue removal of every storage prefix of one gallery. */
export async function enqueueGalleryStorageCleanup(
  tenantId: string,
  galleryId: string
): Promise<void> {
  assertUuid(tenantId, "tenant");
  assertUuid(galleryId, "gallery");
  await withTimeout(
    enqueue(Queues.CLEANUP, { type: "cleanup_gallery", tenantId, galleryId }),
    CLEANUP_ENQUEUE_TIMEOUT_MS
  );
}

/** Queue removal of expired and invalidated ZIP downloads of all galleries. */
export async function enqueueExpiredZipCleanup(): Promise<void> {
  await withTimeout(
    enqueue(Queues.CLEANUP, {
      type: "cleanup_expired_zips",
      keepSeconds: ZIP_LINK_MAX_TTL_SECONDS,
    }),
    CLEANUP_ENQUEUE_TIMEOUT_MS
  );
}
