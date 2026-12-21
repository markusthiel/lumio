import { describe, expect, it } from "vitest";

import { presignGet } from "./storage.js";

/**
 * Storage keeps whatever Content-Type the client sent with its PUT: a
 * presigned PUT does not sign content-type, so "x.jpg" can be stored as
 * text/html whatever upload init said. Storage is served from the app host
 * on another port or from a sibling subdomain, i.e. the same site as the
 * studio, so an active document there can set cookies for the app's domain
 * and send same-site requests with the visitor's cookies.
 *
 * presignGet therefore never lets the stored type through: every signed URL
 * carries a response type derived from the extension of the object KEY, and
 * anything that is not inert media is an attachment.
 */
async function signed(opts: Parameters<typeof presignGet>[0]) {
  const url = new URL(await presignGet(opts));
  return {
    type: url.searchParams.get("response-content-type"),
    disposition: url.searchParams.get("response-content-disposition"),
  };
}

const ORIG = "t/t1/g/g1/orig/11111111-1111-4111-8111-111111111111";
const REND = "t/t1/g/g1/r/11111111-1111-4111-8111-111111111111";

describe("presignGet default response headers", () => {
  it.each([
    // worker renditions
    [`${REND}/thumb.webp`, "image/webp"],
    [`${REND}/web_jpeg.jpg`, "image/jpeg"],
    [`${REND}/preview_p2.webp`, "image/webp"],
    [`${REND}/video_mp4.mp4`, "video/mp4"],
    [`${REND}/poster.webp`, "image/webp"],
    // originals with an uploader-chosen file name
    [`${ORIG}/IMG_0001.JPG`, "image/jpeg"],
    [`${ORIG}/clip.mov`, "video/quicktime"],
    [`${ORIG}/iphone.HEIC`, "image/heic"],
    [`${ORIG}/scan.tiff`, "image/tiff"],
    // video originals the studio plays as a fallback without an mp4 rendition
    [`${ORIG}/clip.avi`, "video/x-msvideo"],
    [`${ORIG}/clip.mkv`, "video/x-matroska"],
    [`${ORIG}/clip.wmv`, "video/x-ms-wmv"],
    [`${ORIG}/clip.flv`, "video/x-flv"],
    [`${ORIG}/clip.mts`, "video/mp2t"],
    [`${ORIG}/clip.3gp`, "video/3gpp"],
    [`${ORIG}/clip.mpg`, "video/mpeg"],
    [`${ORIG}/clip.ogv`, "video/ogg"],
    // appearance and branding assets
    ["t/t1/appearance/studioLogo.webp", "image/webp"],
    ["t/t1/appearance/emailLogo.png", "image/png"],
    ["t/t1/appearance/loginBackground.jfif", "image/jpeg"],
    ["t/t1/appearance/loginLogo.bmp", "image/bmp"],
    ["t/t1/brand/b1/favicon.ico", "image/x-icon"],
    // gallery header assets
    ["t/t1/galleries/g1/assets/hero-0123456789abcdef.jpeg", "image/jpeg"],
    ["t/t1/galleries/g1/assets/logo-0123456789abcdef.png", "image/png"],
    // slideshow audio: older keys took the subtype of the declared type
    ["t/t1/galleries/g1/assets/audio-0123456789abcdef.mpeg", "audio/mpeg"],
    ["t/t1/galleries/g1/assets/audio-0123456789abcdef.mp3", "audio/mpeg"],
    ["t/t1/galleries/g1/assets/audio-0123456789abcdef.mp4", "audio/mp4"],
    ["t/t1/galleries/g1/assets/audio-0123456789abcdef.x-m4a", "audio/mp4"],
    ["t/t1/galleries/g1/assets/audio-0123456789abcdef.ogg", "audio/ogg"],
    ["t/t1/galleries/g1/assets/audio-0123456789abcdef.webm", "audio/webm"],
    ["t/t1/galleries/g1/assets/audio-0123456789abcdef.x-wav", "audio/wav"],
    // legacy audio keys from other declared subtypes
    ["t/t1/galleries/g1/assets/audio-0123456789abcdef.vnd.dlna.adts", "audio/aac"],
    ["t/t1/galleries/g1/assets/audio-0123456789abcdef.aiff", "audio/aiff"],
    ["t/t1/galleries/g1/assets/audio-0123456789abcdef.x-aiff", "audio/aiff"],
    ["t/t1/galleries/g1/assets/audio-0123456789abcdef.aac", "audio/aac"],
    // legacy icon asset keys ("image/x-icon", "image/vnd.microsoft.icon")
    ["t/t1/galleries/g1/assets/logo-0123456789abcdef.x-icon", "image/x-icon"],
    ["t/t1/galleries/g1/assets/logo-0123456789abcdef.vnd.microsoft.icon", "image/x-icon"],
    ["t/t1/galleries/g1/assets/logo-0123456789abcdef.ico", "image/x-icon"],
    ["t/t1/appearance/studioFavicon.x-icon", "image/x-icon"],
  ])("serves %s inline as %s", async (key, type) => {
    expect(await signed({ key })).toEqual({ type, disposition: null });
  });

  it.each([
    // SVG keeps its type so <img>, CSS backgrounds and favicons work (an
    // embedded load ignores the disposition); opened as a page it downloads.
    ["t/t1/appearance/studioLogo.svg", "image/svg+xml"],
    ["t/t1/galleries/g1/assets/logo-0123456789abcdef.svg", "image/svg+xml"],
    ["t/t1/pages/p1/assets/hero-0123456789abcdef.svg", "image/svg+xml"],
    [`${ORIG}/contract.pdf`, "application/pdf"],
  ])("serves %s as an attachment typed %s", async (key, type) => {
    expect(await signed({ key })).toEqual({ type, disposition: "attachment" });
  });

  it.each([
    `${ORIG}/page.html`,
    `${ORIG}/page.htm`,
    `${ORIG}/x.xhtml`,
    `${ORIG}/feed.xml`,
    `${ORIG}/x.svgz`,
    `${ORIG}/x.js`,
    `${ORIG}/x.txt`,
    `${ORIG}/x.html.jpg.html`,
    `${ORIG}/raw.cr2`,
    `${ORIG}/layers.psd`,
    `${ORIG}/no-extension`,
    `${ORIG}/trailing-dot.`,
    `${ORIG}/trailing-space.jpg `,
    "t/t1/galleries/g1/assets/audio-0123456789abcdef.html",
    "t/t1/galleries/g1/assets/hero-0123456789abcdef.html",
    "t/t1/downloads/g1/label_1700000000000.zip",
    // the legacy mappings only apply to their asset key shapes
    `${ORIG}/x.icon`,
    `${ORIG}/x.x-icon`,
    `${ORIG}/x.adts`,
    `${ORIG}/x.x-aiff`,
    "t/t1/galleries/g1/assets/audio-0123456789abcdef.x-icon",
  ])("serves %s as an octet-stream attachment", async (key) => {
    expect(await signed({ key })).toEqual({
      type: "application/octet-stream",
      disposition: "attachment",
    });
  });

  it("takes the extension after the last dot only", async () => {
    expect(await signed({ key: `${ORIG}/x.html.jpg` })).toEqual({
      type: "image/jpeg",
      disposition: null,
    });
  });

  it("keeps a caller's attachment disposition, typed from the key", async () => {
    const disposition = 'attachment; filename="page.html"';
    expect(
      await signed({ key: `${ORIG}/page.html`, responseContentDisposition: disposition })
    ).toEqual({ type: "application/octet-stream", disposition });
    expect(
      await signed({ key: `${ORIG}/a.jpg`, responseContentDisposition: disposition })
    ).toEqual({ type: "image/jpeg", disposition });
  });

  it("keeps a caller's inline disposition for inert media", async () => {
    const disposition = 'inline; filename="a.jpg"';
    expect(
      await signed({ key: `${ORIG}/a.jpg`, responseContentDisposition: disposition })
    ).toEqual({ type: "image/jpeg", disposition });
  });

  it.each([
    `${ORIG}/logo.svg`,
    `${ORIG}/page.html`,
    `${ORIG}/no-extension`,
    `${ORIG}/contract.pdf`,
  ])("does not honour a caller's inline disposition for %s", async (key) => {
    const res = await signed({ key, responseContentDisposition: "inline" });
    expect(res.disposition).toBe("attachment");
  });
});
