import { describe, expect, it } from "vitest";
import { downloadKey, originalKey } from "./storage.js";

const ids = { tenantId: "t1", galleryId: "g1", fileId: "f1" };

describe("storage keys from file names", () => {
  it.each(["..", ".", "...", "../..", "/..", "\\.."])(
    "never produce a dot-only path segment (%j)",
    (filename) => {
      const key = originalKey({ ...ids, filename });
      const last = key.split("/").pop() ?? "";
      expect(last).not.toMatch(/^\.+$/);
      expect(key.startsWith("t/t1/g/g1/orig/f1/")).toBe(true);
    }
  );

  it("keeps normal names", () => {
    expect(originalKey({ ...ids, filename: "IMG_0001.JPG" })).toBe(
      "t/t1/g/g1/orig/f1/IMG_0001.JPG"
    );
  });

  it("does the same for download labels", () => {
    const key = downloadKey({ tenantId: "t1", galleryId: "g1", label: ".." });
    expect(key).toMatch(/^t\/t1\/downloads\/g1\/download_\d+\.zip$/);
  });
});
