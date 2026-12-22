import { describe, expect, it } from "vitest";
import { blockedFileNames } from "./blocked-files";
import { dictionaries, type Locale } from "./i18n/dict";

const files = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: String(i), filename: `${i + 1}.jpg` }));

describe("blockedFileNames", () => {
  it("lists the photos a refused delete names", () => {
    expect(blockedFileNames(files(2))).toBe("1.jpg, 2.jpg");
  });

  it("shortens a long list", () => {
    expect(blockedFileNames(files(8))).toBe("1.jpg, 2.jpg, 3.jpg, 4.jpg, 5.jpg … (+3)");
  });
});

/**
 * The API refuses to delete or reject a photo in a print order with
 * file_has_print_orders, and to reject one that is no longer pending with
 * file_not_pending. Without a text the English API message would show.
 */
describe("apiError texts for refused deletes and rejects", () => {
  for (const locale of Object.keys(dictionaries) as Locale[]) {
    it(`exist in ${locale}`, () => {
      const apiError = dictionaries[locale].apiError as Record<string, string>;
      expect(apiError.fileHasPrintOrders).toContain("{files}");
      expect(apiError.fileNotPending?.length).toBeGreaterThan(10);
    });
  }
});

describe("apiError text for a cart with a photo that is gone (photo_unavailable)", () => {
  for (const locale of Object.keys(dictionaries) as Locale[]) {
    it(`exists in ${locale}`, () => {
      const apiError = dictionaries[locale].apiError as Record<string, string>;
      expect(apiError.photoUnavailable?.length).toBeGreaterThan(10);
    });
  }
});
