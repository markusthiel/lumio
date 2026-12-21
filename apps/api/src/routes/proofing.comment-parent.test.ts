import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A reply's parentId must point to a comment on the same file in the same
 * gallery. Otherwise a reply could hang under a comment of another file or
 * another gallery (and tenant), and an unknown id would hit the foreign key
 * and surface as a 500.
 */

const accessFindFirst = vi.hoisted(() => vi.fn());
const galleryFindUnique = vi.hoisted(() => vi.fn());
const galleryFindFirst = vi.hoisted(() => vi.fn());
const fileFindFirst = vi.hoisted(() => vi.fn());
const commentFindFirst = vi.hoisted(() => vi.fn());
const commentCreate = vi.hoisted(() => vi.fn());
const loadVisitor = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    galleryAccess: { findFirst: accessFindFirst },
    gallery: { findUnique: galleryFindUnique, findFirst: galleryFindFirst },
    file: { findFirst: fileFindFirst },
    comment: { findFirst: commentFindFirst, create: commentCreate },
  },
}));
vi.mock("./galleries.js", () => ({ loadVisitor }));
vi.mock("../services/notifier.js", () => ({
  notifyNewComment: vi.fn(),
  notifySelectionFinished: vi.fn(),
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/webhooks.js", () => ({ publishEvent: vi.fn() }));
vi.mock("../services/events.js", () => ({ publish: vi.fn() }));

import { registerProofingRoutes } from "./proofing.js";

const F = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const G = "99999999-9999-4999-8999-999999999999";
const P = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: "t1", role: "owner", name: "Max" } };
  });
  await registerProofingRoutes(app);
  await app.ready();
  return app;
}

beforeEach(() => {
  loadVisitor.mockReset().mockResolvedValue({ galleryId: G, accessId: "a1" });
  accessFindFirst.mockReset().mockResolvedValue({ canComment: true, label: "Anna" });
  galleryFindUnique.mockReset().mockResolvedValue({ commentsEnabled: true, tenantId: "t1", slug: "s" });
  galleryFindFirst.mockReset().mockResolvedValue({ id: G, commentsEnabled: true });
  fileFindFirst.mockReset().mockResolvedValue({ id: F });
  commentFindFirst.mockReset();
  commentCreate.mockReset().mockImplementation(async ({ data }) => ({ id: "new", ...data }));
});

const routes = [
  { name: "visitor", url: `/g/s/files/${F}/comments` },
  { name: "studio", url: `/galleries/${G}/files/${F}/comments` },
];

describe.each(routes)("POST comment with parentId ($name)", ({ url }) => {
  it("rejects a parent that is not a comment on this file in this gallery", async () => {
    // Parent belongs to another file or gallery, or does not exist at all:
    // the scoped lookup finds nothing.
    commentFindFirst.mockResolvedValue(null);
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url,
      payload: { body: "reply", parentId: P },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_parent");
    expect(commentCreate).not.toHaveBeenCalled();
    expect(commentFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: P, galleryId: G, fileId: F }),
      })
    );
  });

  it("accepts a parent on the same file in the same gallery", async () => {
    commentFindFirst.mockResolvedValue({ id: P });
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url,
      payload: { body: "reply", parentId: P },
    });
    expect(res.statusCode).toBe(201);
    expect(commentCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ parentId: P }) })
    );
  });

  it("does not look up a parent for a top-level comment", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url, payload: { body: "hi" } });
    expect(res.statusCode).toBe(201);
    expect(commentFindFirst).not.toHaveBeenCalled();
    expect(commentCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ parentId: null }) })
    );
  });
});
