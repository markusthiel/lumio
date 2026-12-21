/**
 * Which values the gallery header fields heroUrl / eventLogoUrl /
 * slideshowAudioUrl may hold. GET /g/:slug/assets/:kind presigns them as
 * storage keys, so they must stay inside the gallery's own asset prefix,
 * which is where POST /galleries/:id/assets/presign puts uploads.
 */

/** Storage prefix of a gallery's uploaded header assets. */
export function galleryAssetPrefix(tenantId: string, galleryId: string): string {
  return `t/${tenantId}/galleries/${galleryId}/assets/`;
}

/**
 * Whether a stored value may be served for this gallery: one of its own
 * uploaded asset keys, or an absolute http(s) URL, which the public route
 * passes through as a redirect without presigning.
 */
export function isGalleryAssetRef(
  tenantId: string,
  galleryId: string,
  value: string
): boolean {
  if (/^https?:\/\//.test(value)) return true;
  const prefix = galleryAssetPrefix(tenantId, galleryId);
  return value.startsWith(prefix) && !value.includes("..") && value.length > prefix.length;
}
