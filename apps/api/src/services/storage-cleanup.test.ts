import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The storage prefix of a tenant or gallery is wiped by the worker
 * (tasks.cleanup_storage). The job carries only ids; the worker builds
 * t/<tenantId>/ from them. An id that is not a UUID must never reach the
 * queue: an empty or malformed id would widen the prefix.
 */

const enqueue = vi.hoisted(() => vi.fn());
vi.mock("./queue.js", () => ({
  enqueue,
  Queues: { CLEANUP: "lumio:jobs:cleanup" },
}));

import {
  CLEANUP_ENQUEUE_TIMEOUT_MS,
  enqueueExpiredZipCleanup,
  enqueueGalleryStorageCleanup,
  enqueueTenantStorageCleanup,
} from "./storage-cleanup.js";

const TENANT = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";
const GALLERY = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d";

beforeEach(() => {
  enqueue.mockReset().mockResolvedValue("1-0");
});

describe("enqueueTenantStorageCleanup", () => {
  it("queues cleanup_tenant with the tenant id only", async () => {
    await enqueueTenantStorageCleanup(TENANT);
    expect(enqueue).toHaveBeenCalledWith("lumio:jobs:cleanup", {
      type: "cleanup_tenant",
      tenantId: TENANT,
    });
  });

  for (const bad of ["", " ", "abc", "..", `${TENANT}/`, `${TENANT}/../x`, "*", null, undefined]) {
    it(`refuses ${JSON.stringify(bad)} without queueing`, async () => {
      await expect(enqueueTenantStorageCleanup(bad as unknown as string)).rejects.toThrow(
        /invalid tenant id/
      );
      expect(enqueue).not.toHaveBeenCalled();
    });
  }

  it("propagates a queue failure to the caller", async () => {
    enqueue.mockRejectedValue(new Error("redis down"));
    await expect(enqueueTenantStorageCleanup(TENANT)).rejects.toThrow("redis down");
  });
});

describe("enqueueGalleryStorageCleanup", () => {
  it("queues cleanup_gallery with tenant and gallery id", async () => {
    await enqueueGalleryStorageCleanup(TENANT, GALLERY);
    expect(enqueue).toHaveBeenCalledWith("lumio:jobs:cleanup", {
      type: "cleanup_gallery",
      tenantId: TENANT,
      galleryId: GALLERY,
    });
  });

  it("refuses a malformed gallery id", async () => {
    await expect(enqueueGalleryStorageCleanup(TENANT, "")).rejects.toThrow(/invalid gallery id/);
    await expect(enqueueGalleryStorageCleanup("", GALLERY)).rejects.toThrow(/invalid tenant id/);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("enqueueExpiredZipCleanup", () => {
  it("tells the worker how long handed-out links stay valid", async () => {
    await enqueueExpiredZipCleanup();
    expect(enqueue).toHaveBeenCalledWith("lumio:jobs:cleanup", {
      type: "cleanup_expired_zips",
      keepSeconds: 24 * 60 * 60,
    });
  });
});

/**
 * The shared Redis client queues commands offline and retries forever
 * (maxRetriesPerRequest: null), so with Redis down enqueue() never settles.
 * The cleanup enqueue must give up after a bounded time, so routes can
 * answer 503 and the sweeper moves on to the next tenant.
 */
describe("enqueue timeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const cases = [
    ["tenant", () => enqueueTenantStorageCleanup(TENANT)],
    ["gallery", () => enqueueGalleryStorageCleanup(TENANT, GALLERY)],
  ] as const;

  for (const [what, run] of cases) {
    it(`rejects a ${what} cleanup enqueue that never settles`, async () => {
      vi.useFakeTimers();
      enqueue.mockReturnValue(new Promise(() => {}));
      const p = run();
      const outcome = p.then(
        () => "resolved",
        (err: Error) => err.message
      );
      await vi.advanceTimersByTimeAsync(CLEANUP_ENQUEUE_TIMEOUT_MS - 1);
      let settled = false;
      void outcome.then(() => (settled = true));
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toMatch(/timed out/);
    });
  }

  it("keeps the timeout short enough for an HTTP request", () => {
    expect(CLEANUP_ENQUEUE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(CLEANUP_ENQUEUE_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
  });

  it("leaves no timer behind once the enqueue succeeded", async () => {
    vi.useFakeTimers();
    await enqueueTenantStorageCleanup(TENANT);
    expect(vi.getTimerCount()).toBe(0);
  });
});
