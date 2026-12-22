import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GET /g/:slug/files hands out signed image URLs. When the watermark applies
 * to the visitor, a missing marked version must never be replaced by the
 * clean image: the URL is null and the file is flagged as pending. Videos
 * are not marked at all, thumbnails stay as they are.
 */

const galleryFindUnique = vi.hoisted(() => vi.fn());
const fileFindMany = vi.hoisted(() => vi.fn());
const accessFindUnique = vi.hoisted(() => vi.fn());
const cookie = vi.hoisted(() => ({ aid: null as string | null }));

vi.mock("../db.js", () => ({
  prisma: {
    gallery: { findUnique: galleryFindUnique },
    file: { findMany: fileFindMany },
    galleryAccess: { findUnique: accessFindUnique },
    selection: { findMany: async () => [] },
    comment: { findMany: async () => [] },
    galleryFileLink: { findMany: async () => [] },
  },
}));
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
vi.mock("../services/visitor.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  verifyVisitorToken: () => ({ gid: "g1", aid: cookie.aid, pw: false, pwfp: null }),
}));
vi.mock("../services/storage.js", () => ({
  presignGet: async ({ key }: { key: string }) => `https://s3/${key}`,
}));

import { visitorCookieName } from "../services/visitor.js";
import { registerGalleryRoutes } from "./galleries.js";

type Rendition = [kind: string, page?: number];

function file(kind: string, renditions: Rendition[], pageCount: number | null = null) {
  return {
    id: "f1",
    originalFilename: "x",
    mimeType: "x",
    sizeBytes: BigInt(1),
    kind,
    width: 1,
    height: 1,
    pageCount,
    sortIndex: 0,
    sectionId: null,
    takenAt: null,
    renditions: renditions.map(([k, page = 0]) => ({
      kind: k,
      page,
      storageKey: `${k}-${page}`,
      width: 1,
      height: 1,
      metadata: null,
    })),
  };
}

const CLEAN: Rendition[] = [["thumb"], ["preview"], ["web"]];

function gallery(watermarkEnabled: boolean, downloadEnabled: boolean) {
  galleryFindUnique.mockResolvedValue({
    watermarkEnabled,
    downloadEnabled,
    customerTagFilterEnabled: false,
    customerLabelMode: "hidden",
  });
}

async function listed(f: ReturnType<typeof file>, viaLink = false) {
  fileFindMany.mockResolvedValue([f]);
  cookie.aid = viaLink ? "a1" : null;
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("cookies", {
    getter: () => ({ [visitorCookieName("g1")]: "token" }),
  });
  await registerGalleryRoutes(app);
  const res = await app.inject({ method: "GET", url: "/g/wedding/files" });
  await app.close();
  expect(res.statusCode, res.body).toBe(200);
  return res.json().files[0];
}

describe("GET /g/:slug/files with a watermark", () => {
  beforeEach(() => {
    galleryFindUnique.mockReset();
    fileFindMany.mockReset();
    accessFindUnique.mockReset();
    gallery(true, false);
  });

  it("returns no large image while the marked version is missing", async () => {
    const f = await listed(file("image", CLEAN));
    expect(f).toMatchObject({
      thumbUrl: "https://s3/thumb-0",
      previewUrl: null,
      webUrl: null,
      watermarkPending: true,
    });
  });

  it("returns only the marked version once it exists", async () => {
    const f = await listed(file("raw", [...CLEAN, ["watermarked"]]));
    expect(f).toMatchObject({
      previewUrl: "https://s3/watermarked-0",
      webUrl: "https://s3/watermarked-0",
      watermarkPending: false,
    });
  });

  it("decides per page of a PDF", async () => {
    const f = await listed(
      file(
        "pdf",
        [
          ["thumb", 0], ["web", 0], ["thumb", 1], ["web", 1], ["web", 2],
          // Page order in the result set must not matter.
          ["watermarked", 1], ["watermarked", 0],
        ],
        3
      )
    );
    expect(f.webUrl).toBe("https://s3/watermarked-0");
    expect(f.pages).toEqual([
      { page: 0, thumbUrl: "https://s3/thumb-0", webUrl: "https://s3/watermarked-0", watermarkPending: false },
      { page: 1, thumbUrl: "https://s3/thumb-1", webUrl: "https://s3/watermarked-1", watermarkPending: false },
      { page: 2, thumbUrl: null, webUrl: null, watermarkPending: true },
    ]);
  });

  it("does not use another page's marked version for the first page", async () => {
    const f = await listed(
      file("pdf", [["web", 0], ["web", 1], ["watermarked", 1]], 2)
    );
    expect(f).toMatchObject({ webUrl: null, previewUrl: null, watermarkPending: true });
  });

  it("is not pending when there is no image at all", async () => {
    const f = await listed(file("image", []));
    expect(f).toMatchObject({ webUrl: null, previewUrl: null, watermarkPending: false });
  });

  it("keeps the poster of a video", async () => {
    const f = await listed(file("video", [["thumb"], ["preview"]]));
    expect(f).toMatchObject({
      previewUrl: "https://s3/preview-0",
      watermarkPending: false,
    });
  });

  it("returns the clean images when the watermark is off", async () => {
    gallery(false, false);
    const f = await listed(file("image", CLEAN));
    expect(f).toMatchObject({
      previewUrl: "https://s3/preview-0",
      webUrl: "https://s3/web-0",
      watermarkPending: false,
    });
  });

  // Who may download gets the original anyway and sees clean images. That
  // is the gallery switch AND, for a share link, the right of that link.
  it.each([
    ["anonymous visitor, downloads on", true, undefined, false],
    ["anonymous visitor, downloads off", false, undefined, true],
    ["link with download right, downloads on", true, true, false],
    ["link with download right, downloads off", false, true, true],
    ["link without download right, downloads on", true, false, true],
    ["link removed meanwhile, downloads on", true, null, true],
  ])("%s", async (_name, downloadEnabled, linkMayDownload, marked) => {
    gallery(true, downloadEnabled);
    const row = {
      galleryId: "g1",
      expiresAt: null,
      passwordHash: null,
      finalizedAt: null,
      canSelect: true,
      canComment: true,
      canDownload: linkMayDownload,
    };
    // First lookup: loadVisitor checks the link. Second: its rights.
    accessFindUnique
      .mockResolvedValueOnce(row)
      .mockResolvedValue(linkMayDownload === null ? null : row);
    const f = await listed(
      file("image", [...CLEAN, ["watermarked"]]),
      linkMayDownload !== undefined
    );
    expect(f.webUrl).toBe(marked ? "https://s3/watermarked-0" : "https://s3/web-0");
  });
});
