/**
 * Lumio API — how long presigned links to finished ZIPs stay valid.
 */

// ZIP-Downloads sind potenziell riesig und laufen bei Kunden auch über
// langsame Leitungen. Die presigned Download-URL muss lange genug gültig
// sein, damit ein unterbrochener Download vom Browser (Range-Request)
// wieder aufgenommen werden kann — der globale 1h-Default reicht dafür
// nicht. Optional per Env überschreibbar; Default 24h.
export const ZIP_DOWNLOAD_TTL_SECONDS = (() => {
  const raw = Number(process.env.ZIP_DOWNLOAD_TTL_SECONDS);
  return Number.isFinite(raw) && raw > 0 ? raw : 24 * 60 * 60;
})();

/** Links the studio copies to send them on (…/share-url). */
export const SHARE_TTL_SECONDS = 24 * 60 * 60;

/** How long the objects of an expired ZIP must be kept, so that every link
 *  handed out before still works. */
export const ZIP_LINK_MAX_TTL_SECONDS = Math.max(SHARE_TTL_SECONDS, ZIP_DOWNLOAD_TTL_SECONDS);
