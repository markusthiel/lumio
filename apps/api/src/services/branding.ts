/**
 * Lumio API — Branding Resolver
 *
 * Auflösungsreihenfolge:
 *   1. Galerie-spezifisches Branding (gallery.brandingId)
 *   2. Tenant-Default-Branding (tenant.brandingId)
 *   3. null (Frontend nutzt eingebaute Lumio-Defaults)
 *
 * Asset-URLs: logoUrl und faviconUrl speichern S3-Keys
 * (z.B. `t/<tenantId>/brand/<brandingId>/logo.png`). Beim Ausliefern
 * an Public-Galerien signieren wir den Key mit 24h TTL, sodass der
 * Browser ihn cachen kann.
 *
 * Only keys under the tenant's own prefix are presigned. A stored
 * http(s) URL or a key in another tenant's prefix counts as "no asset"
 * (see lib/tenant-asset-key.ts); nothing in Lumio writes such values.
 */
import { prisma } from "../db.js";
import { presignGet } from "./storage.js";
import { servableTenantAsset } from "../lib/tenant-asset-key.js";

export interface ResolvedBranding {
  id: string;
  name: string;
  logoUrl: string | null;
  /** Helle Logo-Variante fuer dunkle Hintergruende. Wenn null, sollte
   *  der Caller auf logoUrl zurueckfallen. */
  logoLightUrl: string | null;
  faviconUrl: string | null;
  primaryColor: string;
  accentColor: string;
  fontFamily: string;
  introText: string | null;
  footerText: string | null;
  customCss: string | null;
}

const ASSET_TTL_SECONDS = 24 * 3600;

/**
 * Presigned URL for a tenant asset key, or null when the value is empty,
 * an absolute URL or a key outside the tenant's own prefix.
 */
export async function presignTenantAsset(
  tenantId: string,
  value: string | null | undefined,
  ttlSeconds: number
): Promise<string | null> {
  const key = servableTenantAsset(tenantId, value);
  return key ? presignGet({ key, ttlSeconds }) : null;
}

/**
 * Lädt das passende Branding für eine Galerie (mit Tenant-Default-Fallback)
 * und signiert die Asset-URLs.
 */
export async function resolveGalleryBranding(opts: {
  galleryBrandingId: string | null;
  tenantId: string;
}): Promise<ResolvedBranding | null> {
  let branding = null;

  if (opts.galleryBrandingId) {
    branding = await prisma.branding.findUnique({
      where: { id: opts.galleryBrandingId },
    });
  }

  if (!branding) {
    // Tenant-Default
    const tenant = await prisma.tenant.findUnique({
      where: { id: opts.tenantId },
      select: { brandingId: true },
    });
    if (tenant?.brandingId) {
      branding = await prisma.branding.findUnique({
        where: { id: tenant.brandingId },
      });
    }
  }

  if (!branding) return null;

  return {
    id: branding.id,
    name: branding.name,
    logoUrl: await presignTenantAsset(opts.tenantId, branding.logoUrl, ASSET_TTL_SECONDS),
    logoLightUrl: await presignTenantAsset(
      opts.tenantId,
      branding.logoLightUrl,
      ASSET_TTL_SECONDS
    ),
    faviconUrl: await resolveFaviconUrl(opts.tenantId, branding.faviconUrl),
    primaryColor: branding.primaryColor,
    accentColor: branding.accentColor,
    fontFamily: branding.fontFamily,
    introText: branding.introText,
    footerText: branding.footerText,
    customCss: branding.customCss,
  };
}


/**
 * Favicon-Aufloesung: Branding -> Studio -> null (Frontend nimmt dann
 * das Lumio-Default).
 *
 * Eigene Funktion statt inline in den Resolvern, weil sie auch greifen
 * muss, wenn ueberhaupt KEIN Branding-Profil existiert — dann liefert
 * resolveGalleryBranding null, und ein Studio, das nie ein Branding
 * angelegt hat (typischer Self-Hoster), haette sonst nie ein eigenes
 * Favicon, obwohl es eins hochgeladen hat.
 */
export async function resolveFaviconUrl(
  tenantId: string,
  brandingFaviconUrl: string | null | undefined
): Promise<string | null> {
  // A branding favicon that is not one of the tenant's keys counts as unset,
  // so the studio favicon still applies.
  if (servableTenantAsset(tenantId, brandingFaviconUrl)) {
    return presignTenantAsset(tenantId, brandingFaviconUrl, ASSET_TTL_SECONDS);
  }
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { studioFaviconKey: true },
  });
  return presignTenantAsset(tenantId, tenant?.studioFaviconKey, ASSET_TTL_SECONDS);
}

/**
 * Lädt das Tenant-Default-Branding (für die Login-Seite). Anders als
 * resolveGalleryBranding kein Galerie-Override: nur tenant.brandingId.
 * Wenn der Tenant kein Default-Branding gesetzt hat, liefert die
 * Funktion null und das Frontend nutzt sein eingebautes Lumio-Branding.
 */
export async function resolveTenantBranding(
  tenantId: string
): Promise<ResolvedBranding | null> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { brandingId: true },
  });
  if (!tenant?.brandingId) return null;

  const branding = await prisma.branding.findUnique({
    where: { id: tenant.brandingId },
  });
  if (!branding) return null;

  return {
    id: branding.id,
    name: branding.name,
    logoUrl: await presignTenantAsset(tenantId, branding.logoUrl, ASSET_TTL_SECONDS),
    logoLightUrl: await presignTenantAsset(tenantId, branding.logoLightUrl, ASSET_TTL_SECONDS),
    faviconUrl: await resolveFaviconUrl(tenantId, branding.faviconUrl),
    primaryColor: branding.primaryColor,
    accentColor: branding.accentColor,
    fontFamily: branding.fontFamily,
    introText: branding.introText,
    footerText: branding.footerText,
    customCss: branding.customCss,
  };
}
