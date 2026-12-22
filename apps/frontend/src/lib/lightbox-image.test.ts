import { describe, expect, it } from "vitest";

import { lightboxImage } from "./lightbox-image";

const image = { webUrl: "web", previewUrl: "preview", watermarkPending: false };

describe("lightboxImage", () => {
  it("prefers the web version, then the preview", () => {
    expect(lightboxImage(image, 0)).toEqual({ src: "web", pending: false });
    expect(lightboxImage({ ...image, webUrl: null }, 0)).toEqual({
      src: "preview",
      pending: false,
    });
  });

  it("shows nothing while the marked version is being prepared", () => {
    expect(
      lightboxImage({ webUrl: null, previewUrl: null, watermarkPending: true }, 0)
    ).toEqual({ src: null, pending: true });
  });

  it("decides per page of a document", () => {
    const pdf = {
      webUrl: null,
      previewUrl: null,
      watermarkPending: true,
      pages: [
        { page: 0, thumbUrl: "t0", webUrl: null, watermarkPending: true },
        { page: 1, thumbUrl: "t1", webUrl: "p1", watermarkPending: false },
      ],
    };
    expect(lightboxImage(pdf, 0)).toEqual({ src: null, pending: true });
    expect(lightboxImage(pdf, 1)).toEqual({ src: "p1", pending: false });
  });

  it("falls back to the page thumbnail when nothing is pending", () => {
    const pdf = {
      ...image,
      pages: [
        { page: 0, thumbUrl: "t0", webUrl: "p0" },
        { page: 1, thumbUrl: "t1", webUrl: null },
      ],
    };
    expect(lightboxImage(pdf, 1)).toEqual({ src: "t1", pending: false });
  });
});
