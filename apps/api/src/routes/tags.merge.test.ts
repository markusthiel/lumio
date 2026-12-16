import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /tags/:id/merge (#103): assignments move to the target, sub-tags are
 * re-parented, smart collections are rewritten, the source tag is deleted.
 */

const tagFindMany = vi.hoisted(() => vi.fn());
const executeRaw = vi.hoisted(() => vi.fn());
const tagUpdateMany = vi.hoisted(() => vi.fn());
const tagDelete = vi.hoisted(() => vi.fn());
const collFindMany = vi.hoisted(() => vi.fn());
const collUpdate = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    tag: { findMany: tagFindMany },
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({
        $executeRaw: executeRaw,
        tag: { updateMany: tagUpdateMany, delete: tagDelete },
        smartCollection: { findMany: collFindMany, update: collUpdate },
      }),
  },
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));

import { registerTagRoutes } from "./tags.js";

const AIR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const LUFT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const KID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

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

describe("POST /tags/:id/merge (#103)", () => {
  beforeEach(() => {
    tagFindMany.mockReset().mockResolvedValue([
      { id: AIR, parentId: null, name: "Air" },
      { id: LUFT, parentId: null, name: "Luftbild" },
      { id: KID, parentId: AIR, name: "Air Kind" },
    ]);
    executeRaw.mockReset().mockResolvedValueOnce(1).mockResolvedValueOnce(4);
    tagUpdateMany.mockReset();
    tagDelete.mockReset();
    collFindMany.mockReset().mockResolvedValue([
      { id: "c1", filter: { tagIds: [AIR, LUFT], mode: "any" } },
      { id: "c2", filter: { tagIds: [KID] } },
    ]);
    collUpdate.mockReset();
  });

  it("moves everything to the target and deletes the source", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: `/tags/${AIR}/merge`, payload: { into: LUFT } });
    expect(res.json()).toEqual({ into: LUFT, galleries: 1, files: 4, collections: 1 });
    expect(tagUpdateMany).toHaveBeenCalledWith({
      where: { tenantId: "t1", parentId: AIR },
      data: { parentId: LUFT },
    });
    // Duplicate ids collapse, other filter fields stay.
    expect(collUpdate).toHaveBeenCalledWith({
      where: { id: "c1" },
      data: { filter: { tagIds: [LUFT], mode: "any" } },
    });
    expect(tagDelete).toHaveBeenCalledWith({ where: { id: AIR } });
  });

  it("refuses to merge into its own sub-tag", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: `/tags/${AIR}/merge`, payload: { into: KID } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("merge_into_descendant");
    expect(tagDelete).not.toHaveBeenCalled();
  });

  it("refuses merging a tag into itself", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: `/tags/${AIR}/merge`, payload: { into: AIR } });
    expect(res.json().error).toBe("same_tag");
  });
});
