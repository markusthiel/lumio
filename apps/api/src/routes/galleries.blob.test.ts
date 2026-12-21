import Fastify from "fastify";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GET /g/:slug/files/:fileId/blob streams a file from storage through the
 * API origin, which is the origin of the studio UI. Whatever type the
 * uploader declared (and storage kept) must not decide how the browser
 * treats the bytes: HTML or SVG served inline there would run script with
 * the viewer's session.
 */

const galleryFindUnique = vi.hoisted(() => vi.fn());
const fileFindFirst = vi.hoisted(() => vi.fn());
const getObjectStream = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    gallery: { findUnique: galleryFindUnique },
    file: { findFirst: fileFindFirst },
    galleryAccess: { findUnique: vi.fn() },
    downloadLog: { create: vi.fn().mockResolvedValue({}) },
  },
}));
// A live, public gallery without password: the visitor needs no cookie.
vi.mock("../services/gallery-lookup.js", () => ({
  resolveGalleryBySlug: async () => ({
    id: "g1",
    status: "live",
    expiresAt: null,
    passwordHash: null,
    publicAccess: true,
    tenant: { status: "active" },
  }),
}));
vi.mock("../services/storage.js", () => ({
  getObjectStream,
  presignGet: async () => "https://s3.example.com/signed",
  presignPut: async () => "https://s3.example.com/put",
}));

import { registerGalleryRoutes } from "./galleries.js";

const FILE_ID = "11111111-1111-4111-8111-111111111111";

function file(originalFilename: string, mimeType: string, kind = "image") {
  return {
    id: FILE_ID,
    kind,
    storageKey: `t/t1/g/g1/orig/${FILE_ID}/${originalFilename}`,
    originalFilename,
    mimeType,
    sizeBytes: BigInt(4),
    renditions: [],
  };
}

function stored(contentType: string | undefined) {
  getObjectStream.mockResolvedValue({
    body: Readable.from([Buffer.from("<svg onload=alert(1)>")]),
    contentLength: 21,
    contentType,
  });
}

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  await registerGalleryRoutes(app);
  await app.ready();
  return app;
}

async function blob(app: Awaited<ReturnType<typeof buildApp>>, variant = "original") {
  return app.inject({
    method: "GET",
    url: `/g/wedding/files/${FILE_ID}/blob?variant=${variant}`,
  });
}

describe("GET /g/:slug/files/:fileId/blob", () => {
  beforeEach(() => {
    galleryFindUnique.mockReset().mockResolvedValue({
      id: "g1",
      downloadEnabled: true,
      downloadOriginalsEnabled: true,
      downloadWebEnabled: true,
      tenantId: "t1",
    });
    fileFindFirst.mockReset();
    getObjectStream.mockReset();
  });

  it("never serves a .jpg stored as text/html as HTML", async () => {
    fileFindFirst.mockResolvedValue(file("x.jpg", "text/html"));
    stored("text/html");
    const app = await buildApp();
    const res = await blob(app);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/jpeg");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    await app.close();
  });

  it("never serves a .jpg stored as image/svg+xml as SVG", async () => {
    fileFindFirst.mockResolvedValue(file("x.jpg", "image/svg+xml"));
    stored("image/svg+xml");
    const app = await buildApp();
    const res = await blob(app);
    expect(res.headers["content-type"]).toBe("image/jpeg");
    await app.close();
  });

  it.each([
    ["logo.svg", "image/svg+xml"],
    ["page.html", "text/html"],
    ["noext", "text/html"],
  ])("serves %s (stored as %s) as an inert attachment", async (name, type) => {
    fileFindFirst.mockResolvedValue(file(name, type, "other"));
    stored(type);
    const app = await buildApp();
    const res = await blob(app);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/octet-stream");
    expect(String(res.headers["content-disposition"])).toMatch(/^attachment;/);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(String(res.headers["content-security-policy"])).toContain("sandbox");
    await app.close();
  });

  it("still serves a JPEG inline as image/jpeg", async () => {
    fileFindFirst.mockResolvedValue(file("IMG_0001.JPG", "image/jpeg"));
    stored("image/jpeg");
    const app = await buildApp();
    const res = await blob(app);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/jpeg");
    expect(res.headers["content-disposition"]).toBe('inline; filename="IMG_0001.JPG"');
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    await app.close();
  });

  it("still serves an MP4 inline as video/mp4", async () => {
    fileFindFirst.mockResolvedValue(file("clip.mp4", "video/mp4", "video"));
    stored("video/mp4");
    const app = await buildApp();
    const res = await blob(app);
    expect(res.headers["content-type"]).toBe("video/mp4");
    expect(String(res.headers["content-disposition"])).toMatch(/^inline;/);
    await app.close();
  });

  it("serves the web rendition with the rendition's type", async () => {
    fileFindFirst.mockResolvedValue({
      ...file("x.jpg", "text/html"),
      renditions: [{ kind: "web_jpeg", storageKey: "r/web.jpg", format: "jpg" }],
    });
    stored("image/jpeg");
    const app = await buildApp();
    const res = await blob(app, "web");
    expect(res.headers["content-type"]).toBe("image/jpeg");
    expect(res.headers["content-disposition"]).toBe('inline; filename="x_web.jpg"');
    await app.close();
  });
});
