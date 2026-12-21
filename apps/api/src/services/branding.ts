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
 * Wenn das Feld bereits eine externe URL ist (beginnt mit http(s)://),
 * geben wir sie unverändert weiter — erleichtert manuelles Setzen oder
 * spätere Migration zu öffentlichem CDN.
 */
import { prisma } from "../db.js";
import { presignGet } from "./storage.js";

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

/**
 * Whether brandingId, if set, names a branding profile of this tenant.
 * Routes that store a brandingId call this before writing it.
 */
export async function isTenantBranding(
  tenantId: string,
  brandingId: string | null | undefined
): Promise<boolean> {
  if (!brandingId) return true;
  const b = await prisma.branding.findFirst({
    where: { id: brandingId, tenantId },
    select: { id: true },
  });
  return !!b;
}

const ASSET_TTL_SECONDS = 24 * 3600;

async function maybePresign(value: string | null): Promise<string | null> {
  if (!value) return null;
  if (value.startsWith("http://") || value.startsWith("https://")) return value;
  // S3-Key — signieren
  return presignGet({ key: value, ttlSeconds: ASSET_TTL_SECONDS });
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

  // Both lookups are scoped to the gallery's tenant: a stored id that names
  // another tenant's branding (rows written before the routes checked it)
  // counts as no branding at all.
  if (opts.galleryBrandingId) {
    branding = await prisma.branding.findFirst({
      where: { id: opts.galleryBrandingId, tenantId: opts.tenantId },
    });
  }

  if (!branding) {
    // Tenant-Default
    const tenant = await prisma.tenant.findUnique({
      where: { id: opts.tenantId },
      select: { brandingId: true },
    });
    if (tenant?.brandingId) {
      branding = await prisma.branding.findFirst({
        where: { id: tenant.brandingId, tenantId: opts.tenantId },
      });
    }
  }

  if (!branding) return null;

  return {
    id: branding.id,
    name: branding.name,
    logoUrl: await maybePresign(branding.logoUrl),
    logoLightUrl: await maybePresign(branding.logoLightUrl),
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
  if (brandingFaviconUrl) return maybePresign(brandingFaviconUrl);
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { studioFaviconKey: true },
  });
  return tenant?.studioFaviconKey
    ? maybePresign(tenant.studioFaviconKey)
    : null;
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

  const branding = await prisma.branding.findFirst({
    where: { id: tenant.brandingId, tenantId },
  });
  if (!branding) return null;

  return {
    id: branding.id,
    name: branding.name,
    logoUrl: await maybePresign(branding.logoUrl),
    logoLightUrl: await maybePresign(branding.logoLightUrl),
    faviconUrl: await resolveFaviconUrl(tenantId, branding.faviconUrl),
    primaryColor: branding.primaryColor,
    accentColor: branding.accentColor,
    fontFamily: branding.fontFamily,
    introText: branding.introText,
    footerText: branding.footerText,
    customCss: branding.customCss,
  };
}
