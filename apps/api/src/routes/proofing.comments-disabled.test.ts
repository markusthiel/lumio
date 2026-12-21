import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * With comments switched off for a gallery, the studio may still annotate
 * internally. Visitors must not be able to read those comments.
 */

const accessFindUnique = vi.hoisted(() => vi.fn());
const galleryFindUnique = vi.hoisted(() => vi.fn());
const commentFindMany = vi.hoisted(() => vi.fn());
const loadVisitor = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    galleryAccess: { findUnique: accessFindUnique },
    gallery: { findUnique: galleryFindUnique },
    comment: { findMany: commentFindMany },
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
const studioNote = {
  id: "c1",
  authorLabel: "Anna (Studio)",
  authorIsStudio: true,
  body: "internal: retouch this before the client sees it",
  annotation: null,
  parentId: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
};

async function buildApp() {
  const app = Fastify();
  await registerProofingRoutes(app);
  await app.ready();
  return app;
}

beforeEach(() => {
  loadVisitor.mockReset().mockResolvedValue({ galleryId: "g1", accessId: "a1" });
  accessFindUnique.mockReset().mockResolvedValue({ canSeeOthers: false });
  galleryFindUnique.mockReset();
  commentFindMany.mockReset().mockResolvedValue([studioNote]);
});

describe("GET /g/:slug/files/:fileId/comments", () => {
  it("returns no comments when the gallery has comments disabled", async () => {
    galleryFindUnique.mockResolvedValue({ commentsEnabled: false });
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: `/g/demo/files/${F}/comments` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ comments: [] });
    expect(commentFindMany).not.toHaveBeenCalled();
  });

  it("returns comments when the gallery has comments enabled", async () => {
    galleryFindUnique.mockResolvedValue({ commentsEnabled: true });
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: `/g/demo/files/${F}/comments` });
    expect(res.statusCode).toBe(200);
    expect(res.json().comments).toHaveLength(1);
  });
});
