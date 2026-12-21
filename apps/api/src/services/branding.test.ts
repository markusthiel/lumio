import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Branding assets (logo, light logo, favicon) and the studio favicon are
 * storage keys under the tenant's prefix. A stored http(s) URL or a key in
 * another tenant's prefix must never reach a gallery visitor: no URL passed
 * through, no foreign key presigned.
 */

const tenantFindUnique = vi.hoisted(() => vi.fn());
const brandingFindUnique = vi.hoisted(() => vi.fn());
const presignGet = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    tenant: { findUnique: tenantFindUnique },
    branding: { findUnique: brandingFindUnique },
  },
}));
vi.mock("./storage.js", () => ({ presignGet }));

import {
  presignTenantAsset,
  resolveFaviconUrl,
  resolveGalleryBranding,
  resolveTenantBranding,
} from "./branding.js";

const T = "11111111-2222-4333-8444-555555555555";
const OWN_KEY = `t/${T}/brand/b1/logo.png`;
const FOREIGN_KEY = "t/99999999-2222-4333-8444-555555555555/g/g1/orig/secret.jpg";
const EXTERNAL_URL = "https://evil.example/track.png";

function branding(value: string | null) {
  return {
    id: "b1",
    tenantId: T,
    name: "Brand",
    logoUrl: value,
    logoLightUrl: value,
    faviconUrl: value,
    primaryColor: "#000000",
    accentColor: "#ffffff",
    fontFamily: "Inter",
    introText: null,
    footerText: null,
    customCss: null,
  };
}

beforeEach(() => {
  tenantFindUnique.mockReset().mockResolvedValue({ brandingId: "b1", studioFaviconKey: null });
  brandingFindUnique.mockReset();
  presignGet.mockReset().mockImplementation(async ({ key }: { key: string }) => `signed:${key}`);
});

describe("presignTenantAsset", () => {
  it("presigns the tenant's own key", async () => {
    expect(await presignTenantAsset(T, OWN_KEY, 60)).toBe(`signed:${OWN_KEY}`);
    expect(presignGet).toHaveBeenCalledWith({ key: OWN_KEY, ttlSeconds: 60 });
  });

  it("returns null for a stored URL and for a foreign key, without presigning", async () => {
    expect(await presignTenantAsset(T, EXTERNAL_URL, 60)).toBeNull();
    expect(await presignTenantAsset(T, FOREIGN_KEY, 60)).toBeNull();
    expect(await presignTenantAsset(T, null, 60)).toBeNull();
    expect(presignGet).not.toHaveBeenCalled();
  });
});

describe.each([
  ["resolveTenantBranding", () => resolveTenantBranding(T)],
  [
    "resolveGalleryBranding",
    () => resolveGalleryBranding({ galleryBrandingId: "b1", tenantId: T }),
  ],
])("%s", (_name, resolve) => {
  it("does not pass a stored external URL through", async () => {
    brandingFindUnique.mockResolvedValue(branding(EXTERNAL_URL));
    const b = await resolve();
    expect(b?.logoUrl).toBeNull();
    expect(b?.logoLightUrl).toBeNull();
    expect(b?.faviconUrl).toBeNull();
    expect(presignGet).not.toHaveBeenCalled();
  });

  it("does not presign a key in another tenant's prefix", async () => {
    brandingFindUnique.mockResolvedValue(branding(FOREIGN_KEY));
    const b = await resolve();
    expect(b?.logoUrl).toBeNull();
    expect(b?.logoLightUrl).toBeNull();
    expect(b?.faviconUrl).toBeNull();
    expect(presignGet).not.toHaveBeenCalled();
  });

  it("still presigns the tenant's own keys", async () => {
    brandingFindUnique.mockResolvedValue(branding(OWN_KEY));
    const b = await resolve();
    expect(b?.logoUrl).toBe(`signed:${OWN_KEY}`);
    expect(b?.logoLightUrl).toBe(`signed:${OWN_KEY}`);
    expect(b?.faviconUrl).toBe(`signed:${OWN_KEY}`);
  });
});

describe("resolveFaviconUrl", () => {
  it("ignores a stored URL or foreign key in the studio favicon", async () => {
    for (const value of [EXTERNAL_URL, FOREIGN_KEY]) {
      tenantFindUnique.mockResolvedValue({ studioFaviconKey: value });
      expect(await resolveFaviconUrl(T, null)).toBeNull();
    }
    expect(presignGet).not.toHaveBeenCalled();
  });

  it("ignores a stored URL or foreign key passed in as branding favicon", async () => {
    tenantFindUnique.mockResolvedValue({ studioFaviconKey: null });
    expect(await resolveFaviconUrl(T, EXTERNAL_URL)).toBeNull();
    expect(await resolveFaviconUrl(T, FOREIGN_KEY)).toBeNull();
    expect(presignGet).not.toHaveBeenCalled();
  });

  it("presigns the studio's own favicon key", async () => {
    const key = `t/${T}/appearance/studioFavicon.png`;
    tenantFindUnique.mockResolvedValue({ studioFaviconKey: key });
    expect(await resolveFaviconUrl(T, null)).toBe(`signed:${key}`);
  });
});
