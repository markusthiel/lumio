import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GET /tags?folder= (#102): the tag bar in a folder offers only tags used by
 * galleries directly in that folder, plus their parent tags (a parent tag
 * filters its sub-tags too). Counts are limited to those galleries.
 */

const tagFindMany = vi.hoisted(() => vi.fn());
const galleryFindMany = vi.hoisted(() => vi.fn());
const galleryTagGroupBy = vi.hoisted(() => vi.fn());
const fileTagGroupBy = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    tag: { findMany: tagFindMany },
    gallery: { findMany: galleryFindMany },
    galleryTag: { groupBy: galleryTagGroupBy },
    fileTag: { groupBy: fileTagGroupBy },
  },
}));

import { registerTagRoutes } from "./tags.js";

const FOLDER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

// Orte (parent) › Berlin (x, used in folder A), Hamburg (y, only elsewhere),
// a (only on images in folder A).
const TAGS = [
  { id: "orte", name: "Orte", color: "#111", parentId: null, _count: { galleries: 0, files: 0 } },
  { id: "x", name: "Berlin", color: "#222", parentId: "orte", _count: { galleries: 3, files: 0 } },
  { id: "y", name: "Hamburg", color: "#333", parentId: "orte", _count: { galleries: 2, files: 0 } },
  { id: "a", name: "a", color: "#444", parentId: null, _count: { galleries: 0, files: 9 } },
];

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: "t1", role: "owner" } };
  });
  await registerTagRoutes(app);
  await app.ready();
  return app;
}

describe("GET /tags?folder= (#102)", () => {
  beforeEach(() => {
    tagFindMany.mockReset().mockResolvedValue(TAGS);
    galleryFindMany.mockReset().mockResolvedValue([{ id: "g1" }, { id: "g2" }]);
    galleryTagGroupBy.mockReset().mockResolvedValue([{ tagId: "x", _count: { _all: 2 } }]);
    fileTagGroupBy.mockReset().mockResolvedValue([{ tagId: "a", _count: { _all: 5 } }]);
  });

  it("without folder returns every tag with studio-wide counts, as before", async () => {
    const app = await buildApp();
    const res = await app.inject({ url: "/tags" });
    expect(res.json().tags.map((t: { id: string }) => t.id)).toEqual(["orte", "x", "y", "a"]);
    expect(galleryFindMany).not.toHaveBeenCalled();
    await app.close();
  });

  it("in a folder returns gallery tags used there plus their parents", async () => {
    const app = await buildApp();
    const res = await app.inject({ url: `/tags?folder=${FOLDER_A}` });
    const tags = res.json().tags as Array<{ id: string; galleryCount: number }>;
    expect(tags.map((t) => t.id)).toEqual(["orte", "x"]);
    expect(tags.find((t) => t.id === "x")?.galleryCount).toBe(2);
    // Direct galleries of the folder only, and only those the user may see.
    expect(galleryFindMany.mock.calls[0][0].where).toMatchObject({
      tenantId: "t1",
      folderId: FOLDER_A,
    });
    await app.close();
  });

  it("handles galleries without a folder and empty folders", async () => {
    const app = await buildApp();
    await app.inject({ url: "/tags?folder=none" });
    expect(galleryFindMany.mock.calls[0][0].where.folderId).toBeNull();

    galleryFindMany.mockResolvedValue([]);
    const empty = await app.inject({ url: `/tags?folder=${FOLDER_A}` });
    expect(empty.json().tags).toEqual([]);
    expect(galleryTagGroupBy).not.toHaveBeenCalledTimes(2);
    await app.close();
  });
});
