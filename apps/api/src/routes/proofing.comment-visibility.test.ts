import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A visitor may only reply to a comment they are allowed to see. The
 * visitor POST route must apply the same visibility rule as the visitor
 * GET route, and answer an invisible parent exactly like a foreign one.
 */

const accessFindFirst = vi.hoisted(() => vi.fn());
const accessFindUnique = vi.hoisted(() => vi.fn());
const galleryFindUnique = vi.hoisted(() => vi.fn());
const fileFindFirst = vi.hoisted(() => vi.fn());
const commentFindFirst = vi.hoisted(() => vi.fn());
const commentFindMany = vi.hoisted(() => vi.fn());
const commentCreate = vi.hoisted(() => vi.fn());
const loadVisitor = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    galleryAccess: { findFirst: accessFindFirst, findUnique: accessFindUnique },
    gallery: { findUnique: galleryFindUnique },
    file: { findFirst: fileFindFirst },
    comment: {
      findFirst: commentFindFirst,
      findMany: commentFindMany,
      create: commentCreate,
    },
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

import { visitorFilesWhere } from "../lib/gallery-files.js";
import { registerProofingRoutes } from "./proofing.js";

const F = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const G = "99999999-9999-4999-8999-999999999999";
const P = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

async function buildApp() {
  const app = Fastify();
  await registerProofingRoutes(app);
  await app.ready();
  return app;
}

function setVisitor(canSeeOthers: boolean) {
  accessFindFirst.mockResolvedValue({ canComment: true, label: "Anna", canSeeOthers });
  accessFindUnique.mockResolvedValue({ canSeeOthers });
}

beforeEach(() => {
  loadVisitor.mockReset().mockResolvedValue({ galleryId: G, accessId: "a1" });
  accessFindFirst.mockReset();
  accessFindUnique.mockReset();
  galleryFindUnique
    .mockReset()
    .mockResolvedValue({ commentsEnabled: true, tenantId: "t1", slug: "s" });
  fileFindFirst.mockReset().mockResolvedValue({ id: F });
  commentFindFirst.mockReset();
  commentFindMany.mockReset().mockResolvedValue([]);
  commentCreate.mockReset().mockImplementation(async ({ data }) => ({ id: "new", ...data }));
});

async function postReply() {
  const app = await buildApp();
  return app.inject({
    method: "POST",
    url: `/g/s/files/${F}/comments`,
    payload: { body: "reply", parentId: P },
  });
}

async function getComments() {
  const app = await buildApp();
  return app.inject({ method: "GET", url: `/g/s/files/${F}/comments` });
}

describe.each([false, true])("visitor reply visibility (canSeeOthers=%s)", (canSeeOthers) => {
  it("looks the parent up under exactly the rule the GET route lists comments with", async () => {
    setVisitor(canSeeOthers);
    commentFindFirst.mockResolvedValue({ id: P });
    await postReply();
    await getComments();

    const parentWhere = commentFindFirst.mock.calls[0][0].where;
    const listWhere = commentFindMany.mock.calls[0][0].where;
    expect(parentWhere).toEqual({ id: P, ...listWhere });
  });
});

describe("visitor without canSeeOthers", () => {
  it("restricts the parent to studio comments and the visitor's own", async () => {
    setVisitor(false);
    commentFindFirst.mockResolvedValue(null);
    const res = await postReply();

    expect(commentFindFirst.mock.calls[0][0].where).toEqual({
      id: P,
      fileId: F,
      galleryId: G,
      file: visitorFilesWhere(G),
      OR: [{ authorIsStudio: true }, { accessId: "a1" }],
    });
    // Same answer as for a foreign or unknown parent.
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "invalid_parent" });
    expect(commentCreate).not.toHaveBeenCalled();
  });
});
