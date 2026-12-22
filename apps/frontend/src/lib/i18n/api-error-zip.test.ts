import { describe, expect, it } from "vitest";
import { dictionaries, type Locale } from "./dict";

/**
 * Codes the API answers for ZIP downloads. useErrorText() and
 * useWorkerErrorText() map "zip_outdated" to apiError.zipOutdated, so every
 * language needs each text.
 */
const KEYS = ["tooManyZipRequests", "zipOutdated"];

describe("apiError texts for ZIP downloads", () => {
  for (const locale of Object.keys(dictionaries) as Locale[]) {
    it.each(KEYS)(`has %s in ${locale}`, (key) => {
      const apiError = dictionaries[locale].apiError as Record<string, string>;
      expect(apiError[key]?.length ?? 0).toBeGreaterThan(10);
    });
  }
});
