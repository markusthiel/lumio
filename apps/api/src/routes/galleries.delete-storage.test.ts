import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * DELETE /galleries/:id must not answer 204 while the gallery's storage
 * (originals, renditions incl. HLS segments, ZIP cache, gallery assets)
 * was never scheduled for removal. The cleanup_gallery job is queued
 * before the DB delete; if that fails the request fails and the gallery
 * stays, so the user can retry.
 */

const TENANT = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";
const GALLERY = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d";
const calls = vi.hoisted(() => [] as string[]);
const m = vi.hoisted(() => ({
  galleryFindFirst: vi.fn(),
  galleryDelete: vi.fn(),
  printOrderCount: vi.fn(),
  printOrderItemCount: vi.fn(),
  enqueue: vi.fn(),
}));

vi.mock("../db.js", () => ({
  prisma: {
    gallery: { findFirst: m.galleryFindFirst, delete: m.galleryDelete },
    printOrder: { count: m.printOrderCount },
    printOrderItem: { count: m.printOrderItemCount },
    galleryFileLink: { findMany: async () => [] },
    zipDownload: { updateMany: async () => ({ count: 0 }) },
  },
}));
vi.mock("../services/queue.js", () => ({
  Queues: { CLEANUP: "lumio:jobs:cleanup" },
  enqueue: m.enqueue,
}));
vi.mock("../services/audit.js", () => ({ logEvent: async () => {} }));
vi.mock("../services/webhooks.js", () => ({ publishEvent: async () => {} }));
vi.mock("../logger.js", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => ({}) },
}));

import { registerGalleryRoutes } from "./galleries.js";

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", TENANT);
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: TENANT, role: "owner" } };
  });
  await registerGalleryRoutes(app);
  await app.ready();
  return app;
}

beforeEach(() => {
  calls.length = 0;
  for (const fn of Object.values(m)) fn.mockReset();
  m.galleryFindFirst.mockResolvedValue({ id: GALLERY, slug: "s", status: "archived", ownerId: "u1" });
  m.printOrderCount.mockResolvedValue(0);
  m.printOrderItemCount.mockResolvedValue(0);
  m.galleryDelete.mockImplementation(async () => {
    calls.push("delete");
  });
  m.enqueue.mockImplementation(async (_q: string, job: { type: string; galleryId: string }) => {
    calls.push(`${job.type}:${job.galleryId}`);
    return "1-0";
  });
});

describe("DELETE /galleries/:id storage cleanup", () => {
  it("queues cleanup_gallery before the DB delete", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "DELETE", url: `/galleries/${GALLERY}` });
    expect(res.statusCode).toBe(204);
    expect(m.enqueue).toHaveBeenCalledWith("lumio:jobs:cleanup", {
      type: "cleanup_gallery",
      tenantId: TENANT,
      galleryId: GALLERY,
    });
    expect(calls.indexOf(`cleanup_gallery:${GALLERY}`)).toBeLessThan(calls.indexOf("delete"));
    await app.close();
  });

  it("answers 503 and keeps the gallery when queueing fails", async () => {
    m.enqueue.mockRejectedValue(new Error("redis down"));
    const app = await buildApp();
    const res = await app.inject({ method: "DELETE", url: `/galleries/${GALLERY}` });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe("storage_cleanup_unavailable");
    expect(res.json().message).toMatch(/nothing was deleted/i);
    expect(m.galleryDelete).not.toHaveBeenCalled();
    await app.close();
  });

  it("answers 503 instead of hanging when Redis never answers", async () => {
    const app = await buildApp();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    m.enqueue.mockReturnValue(new Promise(() => {}));
    const pending = app.inject({ method: "DELETE", url: `/galleries/${GALLERY}` });
    for (let i = 0; i < 100 && m.enqueue.mock.calls.length === 0; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await vi.advanceTimersByTimeAsync(10_000);
    const res = await pending;
    expect(res.statusCode).toBe(503);
    expect(m.galleryDelete).not.toHaveBeenCalled();
    await app.close();
  });

  it("queues it again after the DB delete", async () => {
    const app = await buildApp();
    await app.inject({ method: "DELETE", url: `/galleries/${GALLERY}` });
    expect(calls.filter((c) => c === `cleanup_gallery:${GALLERY}`)).toHaveLength(2);
    expect(calls.lastIndexOf(`cleanup_gallery:${GALLERY}`)).toBeGreaterThan(calls.indexOf("delete"));
    await app.close();
  });

  // Print order items may point at files of this gallery through a
  // collection gallery (PrintOrder.galleryId is then the collection).
  // PrintOrderItem.fileId is onDelete: Restrict, so the delete would fail
  // with a 500; refuse it up front with the guard's error instead.
  it("refuses deletion when print order items reference its files via another gallery", async () => {
    m.printOrderItemCount.mockResolvedValue(1);
    const app = await buildApp();
    const res = await app.inject({ method: "DELETE", url: `/galleries/${GALLERY}` });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("gallery_has_print_orders");
    expect(m.printOrderItemCount).toHaveBeenCalledWith({
      where: { file: { galleryId: GALLERY } },
    });
    expect(m.enqueue).not.toHaveBeenCalled();
    expect(m.galleryDelete).not.toHaveBeenCalled();
    await app.close();
  });
});

afterEach(() => {
  vi.useRealTimers();
});
