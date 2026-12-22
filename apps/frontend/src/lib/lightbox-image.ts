import type { PublicFile } from "./api";

type LightboxFile = Pick<
  PublicFile,
  "webUrl" | "previewUrl" | "watermarkPending" | "pages"
>;

/** Large image for the lightbox: of one page for multi-page documents, else
 *  of the file. `pending` means the watermarked version is still being
 *  prepared; there is no large image until then. */
export function lightboxImage(
  file: LightboxFile,
  page: number
): { src: string | null; pending: boolean } {
  const pages = file.pages ?? [];
  if (pages.length > 1) {
    const p = pages[page];
    if (p?.watermarkPending) return { src: null, pending: true };
    return { src: p?.webUrl ?? p?.thumbUrl ?? file.webUrl, pending: false };
  }
  return {
    src: file.webUrl ?? file.previewUrl,
    pending: file.watermarkPending ?? false,
  };
}
