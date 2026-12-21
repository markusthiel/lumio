import { describe, expect, it } from "vitest";
import {
  MAX_FILENAME_BYTES,
  contentDisposition,
  sanitizeOriginalFilename,
} from "./filename.js";

// Kept in sync with apps/worker/tests/test_zip_entry_names.py.
const CASES: [string, string][] = [
  ["IMG_0001.JPG", "IMG_0001.JPG"],
  ["../../etc/passwd", "passwd"],
  ["/abs/path/photo.jpg", "photo.jpg"],
  ["C:\\Users\\x\\photo.jpg", "photo.jpg"],
  ["..\\..\\evil.exe", "evil.exe"],
  ["photos/", "photos"],
  ["C:evil.jpg", "C_evil.jpg"],
  ["a\x00b\x1fc\x7f.jpg", "abc.jpg"],
  ["line\nbreak\r.jpg", "linebreak.jpg"],
  ["photo\u202egpj.exe", "photogpj.exe"],
  ["a:b*c?<d>|e.jpg", "a_b_c__d__e.jpg"],
  ['quo"te.jpg', "quo_te.jpg"],
  ["", "file"],
  [".", "file"],
  ["..", "file"],
  ["   ", "file"],
  ["///", "file"],
  ["photo.jpg. . ", "photo.jpg"],
  ["  photo.jpg", "photo.jpg"],
  ["CON", "_CON"],
  ["con.jpg", "_con.jpg"],
  ["LPT1.tar.gz", "_LPT1.tar.gz"],
  ["CONSOLE.jpg", "CONSOLE.jpg"],
  [".hidden", ".hidden"],
  ["Grüße aus Köln – Café.jpg", "Grüße aus Köln – Café.jpg"],
  // No Unicode normalisation: macOS names may be NFD, and the Lightroom
  // plug-in matches the stored name byte for byte.
  ["Gru\u0308ße.jpg", "Gru\u0308ße.jpg"],
  ["日本語の写真.png", "日本語の写真.png"],
  ["con .jpg", "_con.jpg"],
  ["NUL .txt", "_NUL.txt"],
  ["aux. .png", "_aux.png"],
  ["CONIN$", "_CONIN$"],
  ["conout$.log", "_conout$.log"],
  ["COM\u00b9.jpg", "_COM\u00b9.jpg"],
  ["lpt\u00b3", "_lpt\u00b3"],
  ["COM10.jpg", "COM10.jpg"],
  ["x\u00a0.", "x"],
  ["x.\u00a0", "x"],
  ["\u00a0x.jpg", "x.jpg"],
  ["\ufeffphoto.jpg", "photo.jpg"],
  ["a..jpg", "a.jpg"],
  ["..jpg", "file.jpg"],
  ["photo.jp\u00a0", "photo.jp"],
  ["a.\u{1F4F7}\u{1F4F7}", "a.\u{1F4F7}\u{1F4F7}"],
];

const utf8Bytes = (s: string) => Buffer.byteLength(s, "utf8");

describe("sanitizeOriginalFilename", () => {
  it.each(CASES)("%j -> %j", (raw, expected) => {
    expect(sanitizeOriginalFilename(raw)).toBe(expected);
  });

  it.each([
    ...CASES.map((c) => c[0]),
    `${"x".repeat(400)}.jpeg`,
    `${"u\u0308".repeat(150)}.jpg`,
    `CON${" ".repeat(300)}x.jpg`,
    `a.${"x".repeat(400)}`,
    " . . ",
    "a\u00a0.\u00a0.jpg",
  ])("is idempotent for %j", (raw) => {
    const once = sanitizeOriginalFilename(raw);
    expect(sanitizeOriginalFilename(once)).toBe(once);
  });

  it("counts the extension length in code points", () => {
    const ext = `.${"\u{1F4F7}".repeat(10)}`; // 11 code points, 21 UTF-16 units
    expect(sanitizeOriginalFilename(`${"x".repeat(300)}${ext}`).endsWith(ext)).toBe(true);
  });

  it("keeps an NFD name byte-identical", () => {
    const nfd = "Mu\u0308nchen Strasse.CR3";
    expect(Buffer.from(sanitizeOriginalFilename(nfd))).toEqual(Buffer.from(nfd));
  });

  it("never leaves a dangling combining sequence when cutting", () => {
    const out = sanitizeOriginalFilename(`${"u\u0308".repeat(150)}.jpg`);
    const stem = out.slice(0, -4);
    expect(utf8Bytes(stem)).toBeLessThanOrEqual(MAX_FILENAME_BYTES);
    expect(stem.endsWith("u\u0308")).toBe(true);
  });

  it.each(["x".repeat(400), "ü".repeat(400), "日".repeat(400)])(
    "trims long names on a character boundary and keeps the extension",
    (stem) => {
      const out = sanitizeOriginalFilename(`${stem}.jpeg`);
      expect(out.endsWith(".jpeg")).toBe(true);
      expect(utf8Bytes(out)).toBeLessThanOrEqual(MAX_FILENAME_BYTES);
      const kept = out.slice(0, -5);
      expect(stem.startsWith(kept)).toBe(true);
    }
  );

  it("does not treat a very long suffix as an extension", () => {
    expect(utf8Bytes(sanitizeOriginalFilename(`a.${"x".repeat(400)}`))).toBeLessThanOrEqual(
      MAX_FILENAME_BYTES
    );
  });

  it("does not split surrogate pairs", () => {
    const out = sanitizeOriginalFilename(`${"📷".repeat(200)}.jpg`);
    expect(out.endsWith(".jpg")).toBe(true);
    expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    expect(utf8Bytes(out)).toBeLessThanOrEqual(MAX_FILENAME_BYTES);
  });
});

describe("contentDisposition", () => {
  it("writes an ASCII fallback and an RFC 5987 UTF-8 name", () => {
    expect(contentDisposition("attachment", "Grüße.jpg")).toBe(
      `attachment; filename="Gr_e.jpg"; filename*=UTF-8''Gr%C3%BC%C3%9Fe.jpg`
    );
  });

  it("cannot be broken out of with quotes, backslashes or line breaks", () => {
    const h = contentDisposition("attachment", 'a"b\\c\r\nSet-Cookie: x=1.jpg');
    expect(h).not.toMatch(/[\r\n]/);
    const fallback = /filename="([^"]*)"/.exec(h)?.[1];
    expect(fallback).toBeDefined();
    expect(fallback).not.toMatch(/["\\]/);
    expect(h).toContain("filename*=UTF-8''");
    // Exactly two parameters after the type.
    expect(h.split(";").length).toBe(3);
  });

  it("encodes characters that RFC 5987 does not allow raw", () => {
    const h = contentDisposition("inline", "it's (1) x.jpg");
    expect(h.startsWith("inline; ")).toBe(true);
    expect(h).toContain("filename*=UTF-8''it%27s%20%281%29%20x.jpg");
  });

  it("also cleans the name itself", () => {
    expect(contentDisposition("attachment", "../../x.jpg")).toBe(
      `attachment; filename="x.jpg"; filename*=UTF-8''x.jpg`
    );
  });
});

describe("Content-Disposition headers", () => {
  it("are all built with contentDisposition()", async () => {
    const { readdir, readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const root = join(import.meta.dirname, "..");
    const offenders: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else if (p.endsWith(".ts") && !p.endsWith(".test.ts") && !p.endsWith("lib/filename.ts")) {
          const lines = (await readFile(p, "utf8")).split("\n");
          lines.forEach((line, i) => {
            // encodeURIComponent() leaves nothing that could end the quoted
            // string or the header line; galleries.ts keeps one such inline
            // header that another change replaces.
            if (/filename\*?=/.test(line) && !/filename="\$\{encodeURIComponent\(/.test(line))
              offenders.push(`${p.slice(root.length + 1)}:${i + 1}`);
          });
        }
      }
    };
    await walk(root);
    expect(offenders).toEqual([]);
  });
});
