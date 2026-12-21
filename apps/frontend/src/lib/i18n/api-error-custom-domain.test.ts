import { describe, expect, it } from "vitest";
import { dictionaries, type Locale } from "./dict";

/**
 * The API refuses a custom domain or slug with these error codes (studio
 * settings, both super-admin tenant forms). useErrorText() maps a code
 * like "domain_reserved" to apiError.domainReserved, so every language
 * needs each text; otherwise the German API message shows.
 */
const KEYS = ["domainReserved", "domainTaken", "invalidCustomDomain", "slugTaken"];

describe("apiError texts for custom-domain and slug refusals", () => {
  for (const locale of Object.keys(dictionaries) as Locale[]) {
    it.each(KEYS)(`has %s in ${locale}`, (key) => {
      const apiError = dictionaries[locale].apiError as Record<string, string>;
      expect(typeof apiError[key]).toBe("string");
      expect(apiError[key].length).toBeGreaterThan(10);
    });
  }
});
