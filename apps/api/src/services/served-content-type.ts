/**
 * Lumio API — content types for stored files
 *
 * The type an uploaded object is stored with is chosen by the uploader:
 * a presigned PUT does not sign content-type (the AWS presigner leaves it
 * out of the signed headers), so a client can PUT "x.jpg" as text/html or
 * image/svg+xml whatever upload init said. Only multipart uploads get their
 * type from the server (CreateMultipartUpload). The stored type must
 * therefore never decide how a browser treats the bytes:
 *
 *  - storageResponseHeaders(): every presigned GET (services/storage.ts,
 *    presignGet) carries a response type derived from the extension of the
 *    object KEY, from an allowlist. Inert media (raster images, video,
 *    audio) is served inline; SVG keeps its type but is an attachment, so
 *    <img>, CSS and favicon loads still work while opening it as a page
 *    downloads; everything else is an application/octet-stream attachment.
 *    Storage is served from the app host on another port or from a sibling
 *    subdomain (same site), so an active document there could set cookies
 *    for the app's domain.
 *
 *  - servedFileType() / setServedFileHeaders(): the same rule for bytes the
 *    API streams through its own origin (the studio's origin). SVG is not
 *    served from there at all.
 *
 *  - uploadContentType(): at upload init a declared type is kept only when
 *    it is inert and fits the detected kind; otherwise it is replaced by the
 *    canonical type for the extension (or application/octet-stream). This
 *    is bookkeeping, not protection: it keeps File.mimeType clean, decides
 *    the kind on a sane type, and is the type a multipart upload is created
 *    with. A single PUT can still send any type; the two rules above make
 *    that irrelevant.
 */
import type { FastifyReply } from "fastify";

import { detectFileKind } from "./filekind.js";

export const DOWNLOAD_TYPE = "application/octet-stream";
const SVG_TYPE = "image/svg+xml";

/** Types served inline. Only media a browser renders without running
 *  anything; no SVG, HTML, XML or other script-capable formats. */
const INLINE_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jpe: "image/jpeg",
  jfif: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  heic: "image/heic",
  heif: "image/heif",
  heics: "image/heic-sequence",
  heifs: "image/heif-sequence",
  tif: "image/tiff",
  tiff: "image/tiff",
  jp2: "image/jp2",
  j2k: "image/jp2",
  jpf: "image/jpx",
  jpx: "image/jpx",
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  mov: "video/quicktime",
  webm: "video/webm",
  avi: "video/x-msvideo",
  mkv: "video/x-matroska",
  wmv: "video/x-ms-wmv",
  flv: "video/x-flv",
  mts: "video/mp2t",
  m2ts: "video/mp2t",
  "3gp": "video/3gpp",
  "3g2": "video/3gpp2",
  mpg: "video/mpeg",
  mpeg: "video/mpeg",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
};

/** Slideshow audio keys (t/<tenant>/galleries/<gallery>/assets/audio-<rand>.<ext>)
 *  used to take their extension from the declared subtype ("audio/mpeg" ->
 *  ".mpeg", "audio/x-m4a" -> ".x-m4a"); these are audio, not video. */
const AUDIO_ASSET_KEY = /^t\/[^/]+\/galleries\/[^/]+\/assets\/audio-[^/]*$/;
const AUDIO_ASSET_TYPES: Record<string, string> = {
  mp3: "audio/mpeg",
  mpeg: "audio/mpeg",
  mpga: "audio/mpeg",
  mp4: "audio/mp4",
  m4a: "audio/mp4",
  "x-m4a": "audio/mp4",
  aac: "audio/aac",
  "x-aac": "audio/aac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  webm: "audio/webm",
  wav: "audio/wav",
  wave: "audio/wav",
  "x-wav": "audio/wav",
  "vnd.wave": "audio/wav",
  flac: "audio/flac",
  "x-flac": "audio/flac",
  aiff: "audio/aiff",
  "x-aiff": "audio/aiff",
  // "audio/vnd.dlna.adts" (.aac in Chrome/Edge on Windows) -> ".vnd.dlna.adts"
  adts: "audio/aac",
};

/** Gallery logo/hero and appearance asset keys took ".x-icon" or
 *  ".vnd.microsoft.icon" (last extension "icon") from the declared type. */
const IMAGE_ASSET_KEY =
  /^t\/[^/]+\/(galleries\/[^/]+\/assets\/(logo|hero)-[^/]*|appearance\/[^/]*)$/;
const IMAGE_ASSET_TYPES: Record<string, string> = {
  "x-icon": "image/x-icon",
  icon: "image/x-icon",
};

/** Served with their type, but only as an attachment: PDFs can carry
 *  scripts and are never opened from storage or the API as a page. */
const ATTACHMENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
};

/** Canonical upload types beyond the inline ones, per extension. */
const UPLOAD_TYPES: Record<string, string> = {
  ...INLINE_TYPES,
  ...ATTACHMENT_TYPES,
  psd: "image/vnd.adobe.photoshop",
  dng: "image/x-adobe-dng",
};

/** Extension after the last dot, lower case; "" for none or a trailing dot.
 *  Nothing is trimmed: "x.jpg " has the extension "jpg ", which is unknown. */
function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot >= 0 ? filename.slice(dot + 1).toLowerCase() : "";
}

/** How a stored file with this name may be served from the API origin. */
export function servedFileType(filename: string): {
  contentType: string;
  inline: boolean;
} {
  const ext = extensionOf(filename);
  if (Object.hasOwn(INLINE_TYPES, ext)) {
    return { contentType: INLINE_TYPES[ext], inline: true };
  }
  if (Object.hasOwn(ATTACHMENT_TYPES, ext)) {
    return { contentType: ATTACHMENT_TYPES[ext], inline: false };
  }
  return { contentType: DOWNLOAD_TYPE, inline: false };
}

/** Sets the headers for streaming a stored file through the API origin:
 *  a safe type for the name, attachment unless the type is inert media,
 *  no sniffing, and a sandbox in case anything still renders it. */
export function setServedFileHeaders(reply: FastifyReply, filename: string): void {
  const { contentType, inline } = servedFileType(filename);
  reply.header("Content-Type", contentType);
  reply.header(
    "Content-Disposition",
    `${inline ? "inline" : "attachment"}; filename="${encodeURIComponent(filename)}"`
  );
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("Content-Security-Policy", "default-src 'none'; sandbox");
}

/** Type for an object served straight from storage, from its key alone. */
function storageKeyType(key: string): { contentType: string; inline: boolean } {
  const name = key.slice(key.lastIndexOf("/") + 1);
  const ext = extensionOf(name);
  if (AUDIO_ASSET_KEY.test(key) && Object.hasOwn(AUDIO_ASSET_TYPES, ext)) {
    return { contentType: AUDIO_ASSET_TYPES[ext], inline: true };
  }
  if (IMAGE_ASSET_KEY.test(key) && Object.hasOwn(IMAGE_ASSET_TYPES, ext)) {
    return { contentType: IMAGE_ASSET_TYPES[ext], inline: true };
  }
  if (ext === "svg") return { contentType: SVG_TYPE, inline: false };
  return servedFileType(name);
}

/**
 * Response-Content-Type and -Disposition for a presigned GET of `key`.
 *
 *  - The type comes from the key's extension only.
 *  - A caller's attachment disposition is always kept (it names the file);
 *    a caller's inline disposition only for inert media. Everything that is
 *    not inert media gets "attachment".
 */
export function storageResponseHeaders(
  key: string,
  caller?: string
): { contentType: string; contentDisposition?: string } {
  const { contentType, inline } = storageKeyType(key);
  if (caller && /^attachment(\s*;|\s*$)/i.test(caller)) {
    return { contentType, contentDisposition: caller };
  }
  if (!inline) return { contentType, contentDisposition: "attachment" };
  return caller ? { contentType, contentDisposition: caller } : { contentType };
}

// A bare type/subtype, no parameters: browsers send File.type like this.
const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

function isInertForKind(type: string, kind: string): boolean {
  if (type === DOWNLOAD_TYPE) return true;
  // SVG and anything XML-based can carry script.
  if (type.includes("svg") || type.includes("xml")) return false;
  switch (kind) {
    case "image":
    case "heic":
    case "raw":
      return type.startsWith("image/");
    case "video":
      return type.startsWith("video/");
    case "pdf":
      return type === "application/pdf";
    default:
      return type.startsWith("audio/") || type === "application/zip";
  }
}

/** The type to record for an upload of `filename` that the client declared
 *  as `declared`. See the header comment: bookkeeping, not protection. */
export function uploadContentType(filename: string, declared: string): string {
  const type = declared.trim().toLowerCase();
  const kind = detectFileKind(filename, type);
  if (MIME_RE.test(type) && isInertForKind(type, kind)) return type;
  const ext = extensionOf(filename);
  return Object.hasOwn(UPLOAD_TYPES, ext) ? UPLOAD_TYPES[ext] : DOWNLOAD_TYPE;
}
