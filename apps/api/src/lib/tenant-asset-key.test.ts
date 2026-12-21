import { describe, expect, it } from "vitest";
import { isTenantAssetKey, servableTenantAsset } from "./tenant-asset-key.js";

const T = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";

describe("isTenantAssetKey", () => {
  it("accepts appearance and branding keys under the tenant's own prefix", () => {
    expect(isTenantAssetKey(T, `t/${T}/appearance/studioLogo-abc.webp`)).toBe(true);
    expect(isTenantAssetKey(T, `t/${T}/brand/b1/logo.png`)).toBe(true);
  });

  it("rejects another tenant's key", () => {
    expect(isTenantAssetKey(T, `t/${OTHER}/g/g1/orig/secret.jpg`)).toBe(false);
    expect(isTenantAssetKey(T, `t/${OTHER}/appearance/studioLogo.png`)).toBe(false);
  });

  it("rejects a tenant id that only shares a prefix with this one", () => {
    expect(isTenantAssetKey("t1", "t/t10/appearance/logo.png")).toBe(false);
  });

  it("rejects external URLs", () => {
    expect(isTenantAssetKey(T, "https://evil.example/logo.png")).toBe(false);
    expect(isTenantAssetKey(T, "http://evil.example/logo.png")).toBe(false);
  });

  it("rejects path traversal and the bare prefix", () => {
    expect(isTenantAssetKey(T, `t/${T}/appearance/../../${OTHER}/g/x/orig/a.jpg`)).toBe(
      false
    );
    expect(isTenantAssetKey(T, `t/${T}/`)).toBe(false);
  });

  it("rejects an empty tenant id", () => {
    expect(isTenantAssetKey("", "t//appearance/logo.png")).toBe(false);
  });
});

describe("servableTenantAsset", () => {
  it("returns the key when it belongs to the tenant", () => {
    const key = `t/${T}/appearance/emailLogo.webp`;
    expect(servableTenantAsset(T, key)).toBe(key);
  });

  it("returns null for empty, foreign and external values", () => {
    expect(servableTenantAsset(T, null)).toBeNull();
    expect(servableTenantAsset(T, undefined)).toBeNull();
    expect(servableTenantAsset(T, "")).toBeNull();
    expect(servableTenantAsset(T, `t/${OTHER}/appearance/x.png`)).toBeNull();
    expect(servableTenantAsset(T, "https://evil.example/x.png")).toBeNull();
  });
});
