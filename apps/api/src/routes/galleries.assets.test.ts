import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Gallery header assets (event logo, hero image, slideshow audio) are
 * uploaded straight to storage and served through the stable redirect
 * GET /g/:slug/assets/:kind. The uploader picks the stored Content-Type
 * (a presigned PUT does not sign it), so the redirect target must pin a
 * type from the key, and the key's extension must come from an allowlist.
 */

const galleryFindFirst = vi.hoisted(() => vi.fn());
const resolveGalleryBySlug = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    gallery: { findFirst: galleryFindFirst },
  },
}));
vi.mock("../services/gallery-lookup.js", () => ({ resolveGalleryBySlug }));

// The room for uploads has its own test (services/header-assets.unused.test.ts).
vi.mock("../services/header-assets.js", () => ({
  checkHeaderAssets: async () => null,
  checkHeaderAssetUpload: async () => null,
}));

import { registerGalleryRoutes } from "./galleries.js";

const GALLERY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: "t1", role: "owner" } };
  });
  await registerGalleryRoutes(app);
  await app.ready();
  return app;
}

describe("POST /galleries/:id/assets/presign", () => {
  beforeEach(() => {
    galleryFindFirst.mockReset().mockResolvedValue({ id: GALLERY, tenantId: "t1" });
  });

  async function presign(kind: string, contentType: string) {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: `/galleries/${GALLERY}/assets/presign`,
      payload: { kind, contentType, contentLength: 1000 },
    });
    await app.close();
    return res;
  }

  it.each([
    ["logo", "image/png", "png"],
    ["logo", "image/svg+xml", "svg"],
    ["hero", "image/jpeg", "jpg"],
    ["hero", "image/webp", "webp"],
    ["hero", "image/heic", "heic"],
    ["audio", "audio/mpeg", "mp3"],
    ["audio", "audio/mp4", "m4a"],
    ["audio", "audio/x-m4a", "m4a"],
    ["audio", "audio/ogg", "ogg"],
    ["audio", "audio/wav", "wav"],
    // offered by the UI pickers and accepted before the allowlist
    ["logo", "image/x-icon", "ico"],
    ["logo", "image/vnd.microsoft.icon", "ico"],
    ["audio", "audio/vnd.dlna.adts", "aac"], // .aac in Chrome/Edge on Windows
    ["audio", "audio/aiff", "aiff"],
    ["audio", "audio/x-aiff", "aiff"],
  ])("accepts %s as %s and keys it .%s", async (kind, contentType, ext) => {
    const res = await presign(kind, contentType);
    expect(res.statusCode).toBe(200);
    expect(res.json().storageKey).toMatch(
      new RegExp(`^t/t1/galleries/${GALLERY}/assets/${kind}-[0-9a-f]{16}\\.${ext}$`)
    );
  });

  it.each([
    ["logo", "text/html"],
    ["logo", "image/html"],
    ["hero", "image/x-evil"],
    ["hero", "image/jpeg/../x"],
    ["hero", "image/jpeg; charset=utf-8"],
    ["hero", "xx image/png"],
    ["hero", "audio/mpeg"],
    ["audio", "audio/html"],
    ["audio", "audio/mpeg\r\nX: 1"],
    ["audio", "image/png"],
    // browsers cannot play these
    ["audio", "audio/x-ms-wma"],
    ["audio", "audio/3gpp"],
  ])("refuses %s declared as %j", async (kind, contentType) => {
    const res = await presign(kind, contentType);
    expect(res.statusCode).toBe(400);
  });
});

describe("POST /galleries/:id/assets/presign error", () => {
  beforeEach(() => {
    galleryFindFirst.mockReset().mockResolvedValue({ id: GALLERY, tenantId: "t1" });
  });

  it.each([
    ["hero", "image/x-evil", "must be image/*", "JPEG"],
    ["audio", "audio/x-ms-wma", "must be audio/*", "MP3"],
  ])("keeps the code for %s %s and names the accepted formats", async (kind, contentType, code, format) => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: `/galleries/${GALLERY}/assets/presign`,
      payload: { kind, contentType, contentLength: 1000 },
    });
    await app.close();
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe(code);
    expect(res.json().message).toContain(format);
  });
});

describe("GET /g/:slug/assets/:kind", () => {
  function gallery(keys: { heroUrl?: string; eventLogoUrl?: string; slideshowAudioUrl?: string }) {
    resolveGalleryBySlug.mockResolvedValue({
      id: GALLERY,
      tenantId: "t1",
      status: "live",
      publicAccess: true,
      eventLogoUrl: null,
      eventLogoSize: null,
      heroUrl: null,
      slideshowAudioUrl: null,
      tenant: { status: "active" },
      ...keys,
    });
  }

  async function target(kind: string) {
    const app = await buildApp();
    const res = await app.inject({ url: `/g/wedding/assets/${kind}` });
    await app.close();
    expect(res.statusCode).toBe(302);
    const url = new URL(String(res.headers.location));
    return {
      type: url.searchParams.get("response-content-type"),
      disposition: url.searchParams.get("response-content-disposition"),
    };
  }

  const A = `t/t1/galleries/${GALLERY}/assets`;

  it("serves an older hero key with an active extension as a download", async () => {
    gallery({ heroUrl: `${A}/hero-0123456789abcdef.html` });
    expect(await target("hero")).toEqual({
      type: "application/octet-stream",
      disposition: "attachment",
    });
  });

  it("serves an SVG logo typed as SVG but as an attachment", async () => {
    gallery({ eventLogoUrl: `${A}/logo-0123456789abcdef.svg` });
    expect(await target("logo")).toEqual({ type: "image/svg+xml", disposition: "attachment" });
  });

  it("serves a JPEG hero inline", async () => {
    gallery({ heroUrl: `${A}/hero-0123456789abcdef.jpeg` });
    expect(await target("hero")).toEqual({ type: "image/jpeg", disposition: null });
  });

  it("serves slideshow audio keyed .mpeg as audio", async () => {
    gallery({ slideshowAudioUrl: `${A}/audio-0123456789abcdef.mpeg` });
    expect(await target("audio")).toEqual({ type: "audio/mpeg", disposition: null });
  });
});
