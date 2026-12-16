import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #103 – studio-wide file list: wildcard search, filters, bulk tagging.
 */

const fileFindMany = vi.hoisted(() => vi.fn());
const fileCount = vi.hoisted(() => vi.fn());
const tagCount = vi.hoisted(() => vi.fn());
const createMany = vi.hoisted(() => vi.fn());
const deleteMany = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    file: { findMany: fileFindMany, count: fileCount },
    tag: { count: tagCount },
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({ fileTag: { createMany, deleteMany } }),
  },
}));
vi.mock("../services/audit.js", () => ({ logEvent }));
vi.mock("../services/tag-tree.js", () => ({
  expandTagIds: async (_t: string, ids: string[]) =>
    new Map(ids.map((id) => [id, id === "11111111-1111-4111-8111-111111111111" ? [id, "22222222-2222-4222-8222-222222222222"] : [id]])),
}));
vi.mock("../services/storage.js", () => ({ presignGet: async () => "https://s3/thumb" }));

import { buildFileWhere, fileQuerySchema, registerFileBrowseRoutes, wordConditions } from "./files-browse.js";

const TAG_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const F1 = "11111111-1111-4111-8111-111111111111";
const F2 = "22222222-2222-4222-8222-222222222222";
const F3 = "33333333-3333-4333-8333-333333333333";

async function buildApp(role = "owner") {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: "t1", role } };
  });
  await registerFileBrowseRoutes(app);
  await app.ready();
  return app;
}

describe("wordConditions", () => {
  it("plain word: contained anywhere", () => {
    expect(wordConditions("air")).toEqual([{ contains: "air", mode: "insensitive" }]);
  });
  it("4711*air*: starts with 4711, contains air", () => {
    expect(wordConditions("4711*air*")).toEqual([
      { startsWith: "4711", mode: "insensitive" },
      { contains: "air", mode: "insensitive" },
    ]);
  });
  it("*_001.jpg: ends with the last piece", () => {
    expect(wordConditions("*_001.jpg")).toEqual([{ endsWith: "_001.jpg", mode: "insensitive" }]);
  });
});

describe("buildFileWhere", () => {
  const req = {
    tenantId: "t1",
    requireAuth: () => ({ user: { id: "u1", tenantId: "t1", role: "owner" } }),
  } as never;

  it("searches name and tags by default, name only with in=filename", async () => {
    const both = await buildFileWhere(req, fileQuerySchema.parse({ q: "air" }));
    expect(JSON.stringify(both)).toContain("originalFilename");
    expect(JSON.stringify(both)).toContain("tags");
    const name = await buildFileWhere(req, fileQuerySchema.parse({ q: "air", in: "filename" }));
    expect(JSON.stringify(name)).not.toContain('"tags"');
  });

  it("a parent tag also matches files tagged with its sub-tags", async () => {
    const w = await buildFileWhere(req, fileQuerySchema.parse({ tags: F1 }));
    expect(w.AND).toEqual([{ tags: { some: { tagId: { in: [F1, F2] } } } }]);
  });

  it("date range covers whole days and stays inside the tenant", async () => {
    const w = await buildFileWhere(req, fileQuerySchema.parse({ from: "2026-12-01", to: "2026-12-02" }));
    expect(w.AND).toEqual([
      { createdAt: { gte: new Date("2026-12-01T00:00:00.000Z") } },
      { createdAt: { lte: new Date("2026-12-02T23:59:59.999Z") } },
    ]);
    expect(w.gallery).toMatchObject({ tenantId: "t1" });
  });
});

describe("POST /files/bulk-tags", () => {
  beforeEach(() => {
    tagCount.mockReset().mockResolvedValue(1);
    fileFindMany.mockReset().mockResolvedValue([{ id: F1 }, { id: F2 }]);
    createMany.mockReset().mockResolvedValue({ count: 2 });
    deleteMany.mockReset().mockResolvedValue({ count: 0 });
    logEvent.mockReset();
  });

  it("adds the tag to every accessible file and logs it", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/files/bulk-tags",
      payload: { fileIds: [F1, F2, F3], add: [TAG_A], remove: [] },
    });
    expect(res.json()).toEqual({ files: 2, added: 2, removed: 0 });
    expect(createMany).toHaveBeenCalledWith({
      data: [
        { fileId: F1, tagId: TAG_A },
        { fileId: F2, tagId: TAG_A },
      ],
      skipDuplicates: true,
    });
    // Access check runs through the tenant's galleries.
    expect(fileFindMany.mock.calls[0][0].where.gallery).toMatchObject({ tenantId: "t1" });
    expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "files.bulk_tags" }));
  });

  it("refuses tags of another tenant", async () => {
    tagCount.mockResolvedValue(0);
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/files/bulk-tags",
      payload: { fileIds: [F1], add: [TAG_A], remove: [] },
    });
    expect(res.statusCode).toBe(400);
    expect(createMany).not.toHaveBeenCalled();
  });
});

describe("GET /files single-view URLs (#104)", () => {
  it("signs web (or preview) for images and mp4 (or original) for videos", async () => {
    fileCount.mockReset().mockResolvedValue(2);
    fileFindMany.mockReset().mockResolvedValue([
      {
        id: F1, originalFilename: "a.jpg", kind: "image", mimeType: "image/jpeg", sizeBytes: 10n,
        width: 1, height: 1, takenAt: null, createdAt: new Date(), status: "ready", publicVisibility: "visible",
        gallery: { id: "g", title: "G", slug: "g", folderId: null, status: "live" }, tags: [],
        storageKey: "orig/a.jpg",
        renditions: [{ kind: "thumb", storageKey: "t/a" }, { kind: "preview", storageKey: "p/a" }],
      },
      {
        id: F2, originalFilename: "b.mp4", kind: "video", mimeType: "video/mp4", sizeBytes: 10n,
        width: 1, height: 1, takenAt: null, createdAt: new Date(), status: "ready", publicVisibility: "visible",
        gallery: { id: "g", title: "G", slug: "g", folderId: null, status: "live" }, tags: [],
        storageKey: "orig/b.mp4", renditions: [],
      },
    ]);
    const app = await buildApp();
    const res = await app.inject({ url: "/files" });
    const [img, vid] = res.json().files;
    expect(img).toMatchObject({ thumbUrl: "https://s3/thumb", webUrl: "https://s3/thumb", videoUrl: null });
    expect(vid).toMatchObject({ thumbUrl: null, webUrl: null, videoUrl: "https://s3/thumb" });
  });
});
