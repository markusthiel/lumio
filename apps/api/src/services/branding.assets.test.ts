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
    // The resolvers look brandings up with findFirst (tenant-scoped, #165).
    branding: { findUnique: brandingFindUnique, findFirst: brandingFindUnique },
  },
}));
vi.mock("./storage.js", () => ({ presignGet }));

import {
  presignTenantAsset,
  resolvePageFaviconUrl,
  resolveStudioFaviconUrl,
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

describe("resolveStudioFaviconUrl", () => {
  it("ignores a stored URL or foreign key in the studio favicon", async () => {
    for (const value of [EXTERNAL_URL, FOREIGN_KEY]) {
      tenantFindUnique.mockResolvedValue({ studioFaviconKey: value });
      expect(await resolveStudioFaviconUrl(T)).toBeNull();
    }
    expect(presignGet).not.toHaveBeenCalled();
  });

  it("presigns the studio's own favicon key", async () => {
    const key = `t/${T}/appearance/studioFavicon.png`;
    tenantFindUnique.mockResolvedValue({ studioFaviconKey: key });
    expect(await resolveStudioFaviconUrl(T)).toBe(`signed:${key}`);
  });
});

describe("page favicon (resolved branding -> top-level faviconUrl)", () => {
  const STUDIO_KEY = `t/${T}/appearance/studioFavicon.png`;

  it("keeps the branding profile's own favicon", async () => {
    const key = `t/${T}/brand/b1/favicon.png`;
    brandingFindUnique.mockResolvedValue({ ...branding(null), faviconUrl: key });
    const b = await resolveGalleryBranding({ galleryBrandingId: "b1", tenantId: T });
    expect(await resolvePageFaviconUrl(T, b)).toBe(`signed:${key}`);
  });

  it("falls back to the studio favicon for a branding favicon that is unset, a URL or foreign", async () => {
    tenantFindUnique.mockResolvedValue({ brandingId: "b1", studioFaviconKey: STUDIO_KEY });
    for (const value of [null, EXTERNAL_URL, FOREIGN_KEY]) {
      brandingFindUnique.mockResolvedValue({ ...branding(null), faviconUrl: value });
      const b = await resolveTenantBranding(T);
      expect(await resolvePageFaviconUrl(T, b)).toBe(`signed:${STUDIO_KEY}`);
    }
    expect(presignGet).not.toHaveBeenCalledWith(expect.objectContaining({ key: EXTERNAL_URL }));
    expect(presignGet).not.toHaveBeenCalledWith(expect.objectContaining({ key: FOREIGN_KEY }));
  });

  it("uses the studio favicon when there is no branding profile", async () => {
    tenantFindUnique.mockResolvedValue({ studioFaviconKey: STUDIO_KEY });
    expect(await resolvePageFaviconUrl(T, null)).toBe(`signed:${STUDIO_KEY}`);
  });
});
