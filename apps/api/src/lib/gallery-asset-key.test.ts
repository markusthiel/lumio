import { describe, expect, it } from "vitest";
import { isGalleryAssetRef } from "./gallery-asset-key.js";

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

  it("keeps the absolute http(s) URL pass-through the public route serves", () => {
    expect(isGalleryAssetRef(T, G, "https://cdn.example.com/logo.png")).toBe(true);
    expect(isGalleryAssetRef(T, G, "http://cdn.example.com/logo.png")).toBe(true);
  });
});
