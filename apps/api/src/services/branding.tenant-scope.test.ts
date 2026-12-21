import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Rows stored before brandingId was checked on write may still name a
 * branding of another tenant. The resolvers must only ever return a branding
 * of the gallery's / page's own tenant; a foreign one counts as none.
 */

const brandingFindFirst = vi.hoisted(() => vi.fn());
const brandingFindUnique = vi.hoisted(() => vi.fn());
const tenantFindUnique = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    branding: { findFirst: brandingFindFirst, findUnique: brandingFindUnique },
    tenant: { findUnique: tenantFindUnique },
  },
}));
vi.mock("./storage.js", () => ({
  presignGet: vi.fn(async ({ key }: { key: string }) => `https://s3/${key}`),
}));

import { resolveGalleryBranding, resolveTenantBranding } from "./branding.js";

const T = "t1";
const OWN = "own-branding";
const FOREIGN = "foreign-branding";

function row(id: string, tenantId: string) {
  return {
    id,
    tenantId,
    name: `${id} name`,
    logoUrl: null,
    logoLightUrl: null,
    faviconUrl: null,
    primaryColor: "#000000",
    accentColor: "#ffffff",
    fontFamily: "Inter",
    introText: null,
    footerText: null,
    customCss: `/* ${id} */`,
  };
}

const rows = [row(OWN, T), row(FOREIGN, "t2")];

// Behaves like the database: findFirst honours every condition in `where`,
// findUnique only looks at the id.
function lookup(where: { id?: string; tenantId?: string }) {
  return (
    rows.find(
      (r) =>
        r.id === where.id &&
        (where.tenantId === undefined || r.tenantId === where.tenantId)
    ) ?? null
  );
}

beforeEach(() => {
  brandingFindFirst.mockReset().mockImplementation(async ({ where }) => lookup(where));
  brandingFindUnique.mockReset().mockImplementation(async ({ where }) => lookup({ id: where.id }));
  tenantFindUnique.mockReset().mockResolvedValue({ brandingId: null, studioFaviconKey: null });
});

describe("resolveGalleryBranding", () => {
  it("ignores a gallery branding of another tenant", async () => {
    const b = await resolveGalleryBranding({ galleryBrandingId: FOREIGN, tenantId: T });
    expect(b).toBeNull();
  });

  it("falls back to the tenant default instead of a foreign gallery branding", async () => {
    tenantFindUnique.mockResolvedValue({ brandingId: OWN, studioFaviconKey: null });
    const b = await resolveGalleryBranding({ galleryBrandingId: FOREIGN, tenantId: T });
    expect(b?.id).toBe(OWN);
  });

  it("ignores a tenant default that belongs to another tenant", async () => {
    tenantFindUnique.mockResolvedValue({ brandingId: FOREIGN, studioFaviconKey: null });
    const b = await resolveGalleryBranding({ galleryBrandingId: null, tenantId: T });
    expect(b).toBeNull();
  });

  it("returns the gallery's own branding", async () => {
    const b = await resolveGalleryBranding({ galleryBrandingId: OWN, tenantId: T });
    expect(b?.id).toBe(OWN);
  });
});

describe("resolveTenantBranding", () => {
  it("ignores a default branding of another tenant", async () => {
    tenantFindUnique.mockResolvedValue({ brandingId: FOREIGN, studioFaviconKey: null });
    expect(await resolveTenantBranding(T)).toBeNull();
  });

  it("returns the tenant's own default branding", async () => {
    tenantFindUnique.mockResolvedValue({ brandingId: OWN, studioFaviconKey: null });
    expect((await resolveTenantBranding(T))?.id).toBe(OWN);
  });
});
