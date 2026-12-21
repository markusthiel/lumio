import { describe, expect, it } from "vitest";

import {
  servedFileType,
  uploadContentType,
} from "./served-content-type.js";

/**
 * Uploaded files are served from the API origin, the same origin as the
 * studio UI. The type a file is served with must never come from what the
 * uploader declared: an HTML or SVG file served inline there would run
 * script with the viewer's session.
 */
describe("servedFileType", () => {
  it.each([
    ["photo.jpg", "image/jpeg"],
    ["photo.JPEG", "image/jpeg"],
    ["photo.png", "image/png"],
    ["photo.webp", "image/webp"],
    ["photo.avif", "image/avif"],
    ["photo.gif", "image/gif"],
    ["photo.heic", "image/heic"],
    ["photo.heif", "image/heif"],
    ["photo.tif", "image/tiff"],
    ["clip.mp4", "video/mp4"],
    ["clip.m4v", "video/x-m4v"],
    ["clip.mov", "video/quicktime"],
    ["clip.webm", "video/webm"],
    ["song.mp3", "audio/mpeg"],
    ["song.m4a", "audio/mp4"],
    ["song.wav", "audio/wav"],
    ["clip.mkv", "video/x-matroska"],
    // only the part after the last dot counts
    ["page.html.jpg", "image/jpeg"],
    ["PHOTO.JPG", "image/jpeg"],
  ])("serves %s inline as %s", (name, type) => {
    expect(servedFileType(name)).toEqual({ contentType: type, inline: true });
  });

  it("serves a PDF with its type but only as an attachment", () => {
    expect(servedFileType("contract.pdf")).toEqual({
      contentType: "application/pdf",
      inline: false,
    });
  });

  it.each([
    "page.html",
    "page.htm",
    "page.xhtml",
    "logo.svg",
    "logo.svgz",
    "feed.xml",
    "script.js",
    "script.mjs",
    "notes.txt",
    "style.css",
    "movie.swf",
    "raw.cr2",
    "raw.dng",
    "layers.psd",
    "archive.zip",
    "no-extension",
    "trailing-dot.",
    "trailing-space.jpg ",
    "photo.jpg.html",
    "PAGE.HTML",
    "LOGO.SVG",
    "",
  ])("serves %s as an inert download", (name) => {
    expect(servedFileType(name)).toEqual({
      contentType: "application/octet-stream",
      inline: false,
    });
  });
});

describe("uploadContentType", () => {
  it.each([
    // what browsers and the Lightroom plugin send for real files
    ["photo.jpg", "image/jpeg", "image/jpeg"],
    ["photo.png", "image/png", "image/png"],
    ["scan.tif", "image/tiff", "image/tiff"],
    ["layers.psd", "image/vnd.adobe.photoshop", "image/vnd.adobe.photoshop"],
    ["raw.dng", "image/x-adobe-dng", "image/x-adobe-dng"],
    ["raw.cr2", "image/x-canon-cr2", "image/x-canon-cr2"],
    ["raw.nef", "application/octet-stream", "application/octet-stream"],
    ["iphone.heic", "image/heic", "image/heic"],
    ["clip.mov", "video/quicktime", "video/quicktime"],
    ["clip.mp4", "video/mp4", "video/mp4"],
    ["contract.pdf", "application/pdf", "application/pdf"],
    ["archive.zip", "application/octet-stream", "application/octet-stream"],
    ["song.mp3", "audio/mpeg", "audio/mpeg"],
    // case is normalised
    ["photo.jpg", "IMAGE/JPEG", "image/jpeg"],
  ])("keeps a harmless declared type: %s as %s", (name, declared, stored) => {
    expect(uploadContentType(name, declared)).toBe(stored);
  });

  it.each([
    // active types for a file the kind check accepts as an image/video/pdf
    ["photo.jpg", "text/html", "image/jpeg"],
    ["photo.jpg", "image/svg+xml", "image/jpeg"],
    ["photo.jpg", "application/xhtml+xml", "image/jpeg"],
    ["photo.png", "text/xml", "image/png"],
    ["clip.mp4", "text/html", "video/mp4"],
    ["contract.pdf", "text/html", "application/pdf"],
    // a declared type of another kind
    ["photo.jpg", "video/mp4", "image/jpeg"],
    // parameters or junk are never passed through
    ["photo.jpg", "image/jpeg; charset=utf-8", "image/jpeg"],
    ["photo.jpg", "image/jpeg\r\nX-Evil: 1", "image/jpeg"],
    // raw files without a canonical type fall back to a download type
    ["raw.cr2", "text/html", "application/octet-stream"],
    // unknown extension: the kind comes from the declared type, but an
    // active image type is still refused
    ["logo.svg", "image/svg+xml", "application/octet-stream"],
    ["noext", "image/svg+xml", "application/octet-stream"],
    ["page.html", "text/html", "application/octet-stream"],
    ["script.js", "application/javascript", "application/octet-stream"],
    ["noext", "multipart/x-mixed-replace", "application/octet-stream"],
  ])("normalises %s declared as %s to %s", (name, declared, stored) => {
    expect(uploadContentType(name, declared)).toBe(stored);
  });
});
