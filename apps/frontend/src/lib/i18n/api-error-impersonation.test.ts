import { describe, expect, it } from "vitest";
import { dictionaries, type Locale } from "./dict";

/**
 * The API answers 403 { error: "impersonation_not_allowed" } when a super
 * admin, while impersonating a studio user, tries to create something that
 * would outlive the support session (API token, passkey, 2FA, team invite,
 * role change). useErrorText() maps the code to apiError.impersonationNotAllowed,
 * so every language needs that text; otherwise the German API message shows.
 */
describe("apiError.impersonationNotAllowed", () => {
  for (const locale of Object.keys(dictionaries) as Locale[]) {
    it(`has a text in ${locale}`, () => {
      const apiError = dictionaries[locale].apiError as Record<string, string>;
      expect(typeof apiError.impersonationNotAllowed).toBe("string");
      expect(apiError.impersonationNotAllowed.length).toBeGreaterThan(10);
    });
  }
});
