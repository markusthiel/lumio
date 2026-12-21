import { describe, expect, it } from "vitest";
import { isGalleryAssetRef, servableGalleryAsset } from "./gallery-asset-key.js";

const T = "t-1";
const G = "11111111-2222-4333-8444-555555555555";
const OTHER_G = "99999999-2222-4333-8444-555555555555";

describe("isGalleryAssetRef", () => {
  it("accepts a key the presign route hands out for this gallery", () => {
    expect(
      isGalleryAssetRef(T, G, `t/${T}/galleries/${G}/assets/hero-0123456789abcdef.jpeg`)
    ).toBe(true);
  });

  it("rejects an original or rendition of any gallery", () => {
    expect(isGalleryAssetRef(T, G, `t/${T}/g/${G}/orig/abc.jpg`)).toBe(false);
    expect(isGalleryAssetRef(T, G, `t/other/g/${G}/r/abc.webp`)).toBe(false);
  });

  it("rejects another tenant's or another gallery's asset prefix", () => {
    expect(isGalleryAssetRef(T, G, `t/other/galleries/${G}/assets/hero-1.jpg`)).toBe(false);
    expect(isGalleryAssetRef(T, G, `t/${T}/galleries/${OTHER_G}/assets/hero-1.jpg`)).toBe(false);
  });

  it("rejects path traversal and the bare prefix", () => {
    expect(
      isGalleryAssetRef(T, G, `t/${T}/galleries/${G}/assets/../../../g/${G}/orig/a.jpg`)
    ).toBe(false);
    expect(isGalleryAssetRef(T, G, `t/${T}/galleries/${G}/assets/`)).toBe(false);
  });

  it("rejects absolute URLs, so no stored value can send visitors to another host", () => {
    for (const url of [
      "https://cdn.example.com/logo.png",
      "http://cdn.example.com/logo.png",
      "HTTPS://evil.example/x.png",
      "//evil.example/x.png",
      `https://evil.example/t/${T}/galleries/${G}/assets/hero-1.jpg`,
    ]) {
      expect(isGalleryAssetRef(T, G, url)).toBe(false);
    }
  });
});

describe("servableGalleryAsset", () => {
  it("returns the gallery's own asset key", () => {
    const key = `t/${T}/galleries/${G}/assets/logo-0123456789abcdef.png`;
    expect(servableGalleryAsset(T, G, key)).toBe(key);
  });

  it("treats an empty, external or foreign value as no asset", () => {
    expect(servableGalleryAsset(T, G, null)).toBeNull();
    expect(servableGalleryAsset(T, G, "")).toBeNull();
    expect(servableGalleryAsset(T, G, "https://evil.example/x.png")).toBeNull();
    expect(servableGalleryAsset(T, G, `t/other/galleries/${G}/assets/x.png`)).toBeNull();
  });
});
