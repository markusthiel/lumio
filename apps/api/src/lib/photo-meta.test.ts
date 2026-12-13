import { describe, it, expect } from "vitest";
import { photoMetaFromExif } from "./photo-meta.js";

describe("photoMetaFromExif", () => {
  it("picks known camera keys", () => {
    expect(
      photoMetaFromExif({
        lumio: { originalMd5: "x" },
        camera: { camera: "Canon EOS R5", lens: "RF24-70mm", focalLength: 35, focalLength35: 35.4, extra: "no" },
      })
    ).toEqual({ camera: "Canon EOS R5", lens: "RF24-70mm", focalLength: 35, focalLength35: 35 });
  });
  it("returns null without camera data", () => {
    expect(photoMetaFromExif(null)).toBeNull();
    expect(photoMetaFromExif({ lumio: {} })).toBeNull();
    expect(photoMetaFromExif({ camera: {} })).toBeNull();
  });
  it("ignores wrong types", () => {
    expect(photoMetaFromExif({ camera: { camera: 5, focalLength: "35", lens: "  " } })).toBeNull();
    expect(photoMetaFromExif({ camera: { focalLength: -3 } })).toBeNull();
  });
});
