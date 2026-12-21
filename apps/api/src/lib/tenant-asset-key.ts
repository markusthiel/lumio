/**
 * Which values the tenant-level asset fields may hold: the appearance keys
 * on Tenant (studio/login/e-mail logos, studio favicon, login background)
 * and the logo/favicon fields on Branding. Their writers only store storage
 * keys under the tenant's own prefix (t/<tenant>/appearance/ and
 * t/<tenant>/brand/<branding>/; the 2026-06-25 tenant_appearance migration
 * copied branding keys into loginLogoKey / loginBackgroundKey).
 *
 * Absolute URLs are not assets: nothing in Lumio writes them, and passing
 * one on would send visitors, mail recipients or the studio to a host the
 * value names. A key in another tenant's prefix must not be presigned.
 */

/** Storage prefix of everything a tenant owns. */
export function tenantAssetPrefix(tenantId: string): string {
  return `t/${tenantId}/`;
}

/** Whether a value is a storage key inside this tenant's own prefix. */
export function isTenantAssetKey(tenantId: string, value: string): boolean {
  if (!tenantId) return false;
  const prefix = tenantAssetPrefix(tenantId);
  return value.startsWith(prefix) && !value.includes("..") && value.length > prefix.length;
}

/**
 * The stored value if it may be presigned for this tenant, otherwise null.
 * Readers use this so a stored URL or foreign key behaves as "no asset".
 */
export function servableTenantAsset(
  tenantId: string,
  value: string | null | undefined
): string | null {
  return value && isTenantAssetKey(tenantId, value) ? value : null;
}
