import { describe, expect, it } from "vitest";
import { fileErrorText } from "./file-error-text";
import { dictionaries, type Locale } from "./i18n/dict";

/**
 * files.errorMessage holds a code from the worker (apps/worker/error_codes.py)
 * or, for most failures, the plain error text.
 */
const CODES = {
  image_too_large: "imageTooLarge",
  file_processing_crashed: "fileProcessingCrashed",
};

function translator(locale: Locale) {
  return (key: string) => {
    const texts = dictionaries[locale].apiError as Record<string, string>;
    return texts[key.replace("apiError.", "")] ?? key;
  };
}

describe("fileErrorText", () => {
  for (const locale of Object.keys(dictionaries) as Locale[]) {
    for (const [code, key] of Object.entries(CODES)) {
      it(`translates ${code} in ${locale}`, () => {
        const text = fileErrorText(translator(locale), code);
        expect(text).not.toContain(key);
        expect(text).not.toBe(code);
        expect(text.length).toBeGreaterThan(20);
      });
    }
  }

  it("keeps any other text and unknown codes", () => {
    const t = translator("en");
    expect(fileErrorText(t, "ffmpeg failed: 1")).toBe("ffmpeg failed: 1");
    expect(fileErrorText(t, "some_new_code")).toBe("some_new_code");
  });
});
