import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

/** What a comment may contain and how often a visitor may act. */

const commentCreate = vi.hoisted(() => vi.fn());
const accessFindFirst = vi.hoisted(() => vi.fn());
const notifyNewComment = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    galleryAccess: { findFirst: accessFindFirst },
    gallery: {
      findUnique: vi.fn().mockResolvedValue({
        commentsEnabled: true,
        selectionReopenAllowed: true,
        tenantId: "t1",
        slug: "s",
      }),
      findFirst: vi.fn().mockResolvedValue({ id: "g1", commentsEnabled: true }),
    },
    file: { findFirst: vi.fn().mockResolvedValue({ id: "f1" }) },
    comment: { create: commentCreate },
    selection: { count: vi.fn().mockResolvedValue(0) },
  },
}));
vi.mock("./galleries.js", () => ({
  loadVisitor: vi.fn().mockResolvedValue({ galleryId: "g1", accessId: "a1" }),
}));
vi.mock("../services/notifier.js", () => ({
  notifyNewComment,
  notifySelectionFinished: vi.fn(),
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/webhooks.js", () => ({ publishEvent: vi.fn() }));
vi.mock("../services/events.js", () => ({ publish: vi.fn() }));

import { ANNOTATION_LIMITS } from "../lib/annotation.js";
import { PROOFING_RATE_LIMITS, registerProofingRoutes } from "./proofing.js";

async function buildApp() {
  const app = Fastify({ bodyLimit: 50 * 1024 * 1024 });
  await app.register(rateLimit, { max: 1000, timeWindow: "1 minute" });
  app.setErrorHandler((err, _req, reply) =>
    reply.status(err instanceof ZodError ? 400 : err.statusCode ?? 500).send({ error: err.name })
  );
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", role: "owner", name: "Max" } };
  });
  await registerProofingRoutes(app);
  await app.ready();
  return app;
}

beforeEach(() => {
  commentCreate
    .mockReset()
    .mockImplementation(async ({ data }) => ({ id: "c1", ...data }));
  notifyNewComment.mockReset();
  accessFindFirst.mockReset().mockResolvedValue({
    id: "a1",
    label: "Anna",
    canComment: true,
    canSelect: true,
    canSeeOthers: false,
    finalizedAt: null,
  });
});

const VISITOR = "/g/s/files/f1/comments";
const STUDIO = "/galleries/g1/files/f1/comments";
const arrow = { kind: "arrow", color: "red", from: [0, 0], to: [1, 1] };

describe.each([VISITOR, STUDIO])("POST %s", (url) => {
  const post = async (payload: object) =>
    (await buildApp()).inject({ method: "POST", url, payload });

  it("stores a drawing without a text", async () => {
    const annotation = { version: 1, strokes: [arrow] };
    expect((await post({ body: "", annotation })).statusCode).toBe(201);
    expect(commentCreate.mock.calls[0][0].data.annotation).toEqual(annotation);
  });

  it("refuses anything that is not a drawing, and empty comments", async () => {
    for (const payload of [
      { body: "x", annotation: { anything: ["goes"] } },
      { body: " ", annotation: { version: 1, strokes: [] } },
      { body: "" },
    ]) {
      expect((await post(payload)).statusCode).toBe(400);
    }
    expect(commentCreate).not.toHaveBeenCalled();
  });

  it("refuses an oversized request", async () => {
    const res = await post({ body: "x", junk: "y".repeat(ANNOTATION_LIMITS.bodyBytes) });
    expect(res.statusCode).toBe(413);
  });
});

describe("visitor", () => {
  it("always signs with the name on their link", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: VISITOR,
      payload: { body: "x", authorLabel: "Max (Studio)" },
    });
    expect(res.statusCode).toBe(201);
    expect(commentCreate.mock.calls[0][0].data.authorLabel).toBe("Anna");
    expect(notifyNewComment.mock.calls[0][0]).toMatchObject({
      authorLabel: "Anna",
      accessId: "a1",
    });
  });

  it.each([
    [VISITOR, PROOFING_RATE_LIMITS.comment.max],
    ["/g/s/finalize", PROOFING_RATE_LIMITS.submit.max],
    ["/g/s/selection/reopen", PROOFING_RATE_LIMITS.submit.max],
  ])("is limited on %s", async (url, max) => {
    const app = await buildApp();
    const post = () => app.inject({ method: "POST", url, payload: { body: "x" } });
    for (let i = 0; i < max; i++) expect((await post()).statusCode).not.toBe(429);
    const refused = await post();
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error).toBe("too_many_requests");
  });
});
