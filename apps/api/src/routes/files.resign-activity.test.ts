import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /uploads/:fileId/resign records activity on the row, so the stale
 * upload sweep (services/stale-uploads.ts) measures idleness from the last
 * resign and not from init.
 */

const { findFirst, updateMany } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  updateMany: vi.fn(),
}));

vi.mock("../db.js", () => ({ prisma: { file: { findFirst, updateMany } } }));
vi.mock("../services/storage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/storage.js")>()),
  presignPut: vi.fn(async () => "https://s3/put"),
  presignUploadPart: vi.fn(async () => "https://s3/part"),
}));
vi.mock("../services/queue.js", () => ({ enqueue: vi.fn(), Queues: {} }));
vi.mock("../services/events.js", () => ({ publish: vi.fn() }));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/zip-cache.js", () => ({ invalidateZipCacheForGallery: vi.fn() }));

import { registerFileRoutes } from "./files.js";

const FILE_ID = "11111111-1111-4111-8111-111111111111";

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: "t1", role: "owner" } };
  });
  await registerFileRoutes(app);
  await app.ready();
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  findFirst.mockResolvedValue({
    id: FILE_ID,
    status: "uploading",
    storageKey: "t/1/g/2/orig/3/photo.jpg",
    originalFilename: "photo.jpg",
    mimeType: "image/jpeg",
    sizeBytes: 1000n,
    gallery: { tenantId: "t1", ownerId: "u1", collaborators: [] },
  });
  updateMany.mockResolvedValue({ count: 1 });
});

describe("POST /uploads/:fileId/resign", () => {
  it("records activity on the row while it is still uploading", async () => {
    const app = await buildApp();
    const before = Date.now();

    const res = await app.inject({ method: "POST", url: `/uploads/${FILE_ID}/resign`, payload: {} });

    expect(res.statusCode).toBe(200);
    expect(res.json().uploadUrl).toBe("https://s3/put");
    expect(updateMany).toHaveBeenCalledTimes(1);
    const args = updateMany.mock.calls[0][0];
    expect(args.where).toEqual({ id: FILE_ID, status: "uploading" });
    expect(args.data.updatedAt).toBeInstanceOf(Date);
    expect(args.data.updatedAt.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("hands out no URLs when the row was removed or moved on in the meantime", async () => {
    updateMany.mockResolvedValue({ count: 0 });
    const app = await buildApp();

    const res = await app.inject({ method: "POST", url: `/uploads/${FILE_ID}/resign`, payload: {} });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "not_uploadable" });
    expect(res.body).not.toContain("https://s3/");
  });
});
