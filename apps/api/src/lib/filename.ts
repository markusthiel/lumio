/**
 * File names from users (studio uploads, plug-ins, upload-link guests).
 *
 * A stored originalFilename ends up as a ZIP entry name (worker archives,
 * XMP export), a download file name (Content-Disposition) and part of the
 * storage key. Unchecked, "../../x", "/etc/x", "C:\x" or control
 * characters make archives that extract outside the target folder (zip
 * slip) or break headers.
 *
 * sanitizeOriginalFilename() applies the same rules as the worker's
 * ziputil.safe_entry_name(); keep both in sync (shared test cases in
 * filename.test.ts and apps/worker/tests/test_zip_entry_names.py).
 */

/** Longest name in UTF-8 bytes. File systems allow 255 per path component;
 *  the rest leaves room for de-duplication suffixes. */
export const MAX_FILENAME_BYTES = 200;

const FALLBACK_NAME = "file";
const MAX_EXT_CHARS = 16;

// C0/C1 control characters, DEL, line/paragraph separators, BOM/zero-width
// no-break space and bidi controls (U+202E turns "photo<RLO>gpj.exe" into
// "photoexe.jpg" on screen).
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;
// Spaces trimmed at the ends. Spelled out (not \s / trim()) so the worker's
// ziputil.py trims exactly the same characters.
const SPACES = "[ \\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000]";
const LEADING_SPACES = new RegExp(`^${SPACES}+`);
const TRAILING_SPACES_DOTS = new RegExp(`(?:${SPACES}|\\.)+$`);
const ONLY_SPACES = new RegExp(`^${SPACES}*$`);
// Not allowed in Windows file names; ":" also selects an NTFS stream.
const WINDOWS_INVALID = /[<>:"|?*]/g;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i;
const COMBINING_MARK = /^\p{M}$/u;

function utf8Length(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/** Cut to at most maxBytes of UTF-8 on a code point boundary; if the cut
 *  would separate a base character from its combining marks, drop the
 *  whole sequence. */
function truncateUtf8(text: string, maxBytes: number): string {
  const chars = [...text];
  let n = 0;
  let used = 0;
  while (n < chars.length && used + utf8Length(chars[n]) <= maxBytes) {
    used += utf8Length(chars[n]);
    n++;
  }
  while (n > 0 && n < chars.length && COMBINING_MARK.test(chars[n])) n--;
  return chars.slice(0, n).join("");
}

/** Extension of up to MAX_EXT_CHARS code points, else none. */
function splitExt(name: string): [string, string] {
  const dot = name.lastIndexOf(".");
  if (dot > 0 && [...name.slice(dot)].length <= MAX_EXT_CHARS) {
    return [name.slice(0, dot), name.slice(dot)];
  }
  return [name, ""];
}

function trim(text: string): string {
  return text.replace(LEADING_SPACES, "").replace(TRAILING_SPACES_DOTS, "");
}

/** One safe file name (no path) derived from a user-supplied name.
 *
 *  Keeps the base name only (both separators), drops control, BOM and bidi
 *  characters, replaces characters Windows refuses, trims leading spaces
 *  and trailing dots/spaces, maps empty/"."/".." to "file", prefixes
 *  Windows device names and trims long names while keeping the extension.
 *  The Unicode form is left as it is (no normalisation): the Lightroom
 *  plug-in matches stored names byte for byte and macOS names may be NFD.
 *  Idempotent: a second pass returns the same name. */
export function sanitizeOriginalFilename(name: string | null | undefined): string {
  let text = (name ?? "").replace(INVISIBLE, "");
  const parts = text.split(/[\\/]/).filter((p) => !ONLY_SPACES.test(p));
  text = parts.length > 0 ? parts[parts.length - 1] : "";
  text = trim(text.replace(WINDOWS_INVALID, "_"));
  if (text === "") return FALLBACK_NAME;

  const [rawStem, ext] = splitExt(text);
  const budget = MAX_FILENAME_BYTES - utf8Length(ext);
  let stem = trim(truncateUtf8(trim(rawStem), budget)) || FALLBACK_NAME;
  if (WINDOWS_RESERVED.test(stem.split(".")[0])) stem = `_${stem}`;
  return stem + ext;
}

/** RFC 5987 value: encodeURIComponent leaves ' ( ) * unescaped, which are
 *  not attr-chars. */
function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/** Content-Disposition value for a download (RFC 6266): a plain ASCII
 *  `filename` for old clients plus the exact UTF-8 name in `filename*`.
 *  The name is cleaned first, so nothing in it can end the quoted string,
 *  add parameters or break the header line. */
export function contentDisposition(
  type: "attachment" | "inline",
  filename: string
): string {
  const clean = sanitizeOriginalFilename(filename);
  const fallback =
    clean.replace(/[^\x20-\x7e]+/g, "_").replace(/["\\%;]/g, "_") || FALLBACK_NAME;
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encodeRfc5987(clean)}`;
}
