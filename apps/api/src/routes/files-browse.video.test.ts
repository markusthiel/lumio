import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GET /files signs the original of a video that has no mp4 rendition yet,
 * so the studio can play it. Storage would serve it with the Content-Type
 * the uploader sent with its PUT; the signed URL must pin a type from the
 * key instead (presignGet default), and a non-media key must download.
 */

const fileFindMany = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    file: { findMany: fileFindMany, count: async () => 1 },
    tag: { count: async () => 0 },
  },
}));
vi.mock("../services/audit.js", () => ({ logEvent: async () => {} }));

import { registerFileBrowseRoutes } from "./files-browse.js";

const F1 = "11111111-1111-4111-8111-111111111111";

function video(originalFilename: string, renditions: { kind: string; storageKey: string }[] = []) {
  return {
    id: F1, originalFilename, kind: "video", mimeType: "video/mp4", sizeBytes: 10n,
    width: 1, height: 1, takenAt: null, createdAt: new Date(), status: "ready", publicVisibility: "visible",
    gallery: { id: "g1", title: "G", slug: "g", folderId: null, status: "live" }, tags: [],
    storageKey: `t/t1/g/g1/orig/${F1}/${originalFilename}`,
    renditions,
  };
}

async function videoUrl(originalFilename: string, renditions?: { kind: string; storageKey: string }[]) {
  fileFindMany.mockResolvedValue([video(originalFilename, renditions)]);
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: "t1", role: "owner" } };
  });
  await registerFileBrowseRoutes(app);
  const res = await app.inject({ url: "/files" });
  await app.close();
  expect(res.statusCode).toBe(200);
  const url = new URL(res.json().files[0].videoUrl);
  return {
    path: url.pathname,
    type: url.searchParams.get("response-content-type"),
    disposition: url.searchParams.get("response-content-disposition"),
  };
}

describe("GET /files video fallback to the original", () => {
  beforeEach(() => fileFindMany.mockReset());

  it.each([
    ["clip.mov", "video/quicktime"],
    ["clip.avi", "video/x-msvideo"],
    ["clip.mkv", "video/x-matroska"],
  ])("plays %s inline as %s", async (name, type) => {
    const res = await videoUrl(name);
    expect(res.path).toContain(`/orig/${F1}/${name}`);
    expect(res).toMatchObject({ type, disposition: null });
  });

  it("downloads an original whose name is not a media type", async () => {
    // detectFileKind falls back to the declared type for an unknown
    // extension, so "x.html" declared as video/mp4 is a video.
    expect(await videoUrl("x.html")).toMatchObject({
      type: "application/octet-stream",
      disposition: "attachment",
    });
  });

  it("prefers the mp4 rendition", async () => {
    const res = await videoUrl("clip.avi", [
      { kind: "video_mp4", storageKey: `t/t1/g/g1/r/${F1}/video_mp4.mp4` },
    ]);
    expect(res.path).toContain("video_mp4.mp4");
    expect(res.type).toBe("video/mp4");
  });
});
