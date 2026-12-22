import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #104 collection galleries: linking keeps request order, appends after the
 * existing links, only takes files the user may see, and fills in missing
 * watermark renditions under the file's own gallery.
 */

const galleryFindFirst = vi.hoisted(() => vi.fn());
const fileFindMany = vi.hoisted(() => vi.fn());
const linkAggregate = vi.hoisted(() => vi.fn());
const linkCreateMany = vi.hoisted(() => vi.fn());
const linkDeleteMany = vi.hoisted(() => vi.fn());
const enqueue = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    gallery: { findFirst: galleryFindFirst },
    file: { findMany: fileFindMany },
    galleryFileLink: {
      aggregate: linkAggregate,
      createMany: linkCreateMany,
      deleteMany: linkDeleteMany,
    },
    zipDownload: { updateMany: async () => ({ count: 0 }) },
  },
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/queue.js", () => ({ enqueue, Queues: { FILE_PROCESSING: "files" } }));

import { registerCollectionLinkRoutes } from "./collection-links.js";
import { galleryFilesWhere } from "../lib/gallery-files.js";

const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const X = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: "t1", role: "owner" } };
  });
  await registerCollectionLinkRoutes(app);
  await app.ready();
  return app;
}

describe("galleryFilesWhere", () => {
  it("matches own files and referenced files", () => {
    expect(galleryFilesWhere("g1")).toEqual({
      OR: [{ galleryId: "g1" }, { collectionLinks: { some: { galleryId: "g1" } } }],
    });
  });
});

describe("POST /galleries/:id/links", () => {
  beforeEach(() => {
    galleryFindFirst.mockReset().mockResolvedValue({ id: C, watermarkEnabled: false });
    fileFindMany.mockReset().mockResolvedValue([
      { id: A, galleryId: "src1" },
      { id: B, galleryId: "src2" },
    ]);
    linkAggregate.mockReset().mockResolvedValue({ _max: { sortIndex: 4 } });
    linkCreateMany.mockReset().mockResolvedValue({ count: 2 });
    enqueue.mockReset().mockResolvedValue(undefined);
  });

  it("appends in request order and skips files the user cannot see", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: `/galleries/${C}/links`,
      payload: { fileIds: [B, X, A] },
    });
    expect(res.json()).toEqual({ added: 2, skipped: 1 });
    expect(linkCreateMany).toHaveBeenCalledWith({
      data: [
        { galleryId: C, fileId: B, sortIndex: 5 },
        { galleryId: C, fileId: A, sortIndex: 6 },
      ],
      skipDuplicates: true,
    });
    expect(galleryFindFirst.mock.calls[0][0].where).toMatchObject({ kind: "collection", tenantId: "t1" });
  });

  it("404 for a standard gallery", async () => {
    galleryFindFirst.mockResolvedValue(null);
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: `/galleries/${C}/links`, payload: { fileIds: [A] } });
    expect(res.statusCode).toBe(404);
    expect(linkCreateMany).not.toHaveBeenCalled();
  });

  it("queues missing watermarks under the file's own gallery", async () => {
    galleryFindFirst.mockResolvedValue({ id: C, watermarkEnabled: true });
    fileFindMany
      .mockResolvedValueOnce([{ id: A, galleryId: "src1" }])
      .mockResolvedValueOnce([{ id: A, galleryId: "src1" }]);
    const app = await buildApp();
    await app.inject({ method: "POST", url: `/galleries/${C}/links`, payload: { fileIds: [A] } });
    expect(enqueue).toHaveBeenCalledWith("files", expect.objectContaining({ fileId: A, galleryId: "src1" }));
  });
});

describe("POST /galleries/:id/links/remove", () => {
  it("only removes references of this collection gallery", async () => {
    galleryFindFirst.mockReset().mockResolvedValue({ id: C, watermarkEnabled: false });
    linkDeleteMany.mockReset().mockResolvedValue({ count: 1 });
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: `/galleries/${C}/links/remove`,
      payload: { fileIds: [A] },
    });
    expect(res.json()).toEqual({ removed: 1 });
    expect(linkDeleteMany).toHaveBeenCalledWith({ where: { galleryId: C, fileId: { in: [A] } } });
  });
});
