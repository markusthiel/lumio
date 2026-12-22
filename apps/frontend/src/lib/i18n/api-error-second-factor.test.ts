import { describe, expect, it } from "vitest";
import { dictionaries, type Locale } from "./dict";

/**
 * The API answers 429 { error: "second_factor_throttled" } after too many
 * incorrect 2FA codes for an account. Without a text the English API message
 * would show in every language. A code also counts as incorrect when it was
 * used before, so that text has to say so.
 */
describe("second-factor error texts", () => {
  for (const locale of Object.keys(dictionaries) as Locale[]) {
    it(`exist in ${locale}`, () => {
      const dict = dictionaries[locale];
      const apiError = dict.apiError as Record<string, string>;
      expect(apiError.secondFactorThrottled?.length).toBeGreaterThan(20);
      expect(apiError.invalidToken.length).toBeGreaterThan(40);
    });
  }
});
