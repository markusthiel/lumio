/**
 * Which values the gallery header fields heroUrl / eventLogoUrl /
 * slideshowAudioUrl may hold. GET /g/:slug/assets/:kind presigns them as
 * storage keys, so they must stay inside the gallery's own asset prefix,
 * which is where POST /galleries/:id/assets/presign puts uploads.
 *
 * Absolute URLs are not accepted: nothing in Lumio writes them (the studio
 * only ever stores the key it got from the presign route), and serving one
 * would send gallery visitors to a host the studio user picked.
 */

/** Storage prefix of a gallery's uploaded header assets. */
export function galleryAssetPrefix(tenantId: string, galleryId: string): string {
  return `t/${tenantId}/galleries/${galleryId}/assets/`;
}

/** Whether a value is one of this gallery's own uploaded asset keys. */
export function isGalleryAssetRef(
  tenantId: string,
  galleryId: string,
  value: string
): boolean {
  const prefix = galleryAssetPrefix(tenantId, galleryId);
  return value.startsWith(prefix) && !value.includes("..") && value.length > prefix.length;
}

/**
 * The stored value if it may be served for this gallery, otherwise null.
 * Readers use this so rows written before PATCH validated these fields
 * (foreign keys, external URLs) behave as if no asset were set.
 */
export function servableGalleryAsset(
  tenantId: string,
  galleryId: string,
  value: string | null | undefined
): string | null {
  return value && isGalleryAssetRef(tenantId, galleryId, value) ? value : null;
}
