import { describe, expect, it } from "vitest";
import { dictionaries, type Locale } from "./i18n/dict";
import { webhookErrorText } from "./webhook-error-text";

/**
 * webhook_deliveries.errorMessage and the result of a test delivery hold a
 * code (apps/api/src/services/webhooks.ts, apps/worker/error_codes.py).
 */
const CODES = [
  "webhook_url_not_allowed",
  "webhook_unreachable",
  "webhook_redirect",
  "webhook_http_error",
  "webhook_inactive",
];

function translator(locale: Locale) {
  return (key: string) => {
    const texts = dictionaries[locale].apiError as Record<string, string>;
    return texts[key.replace("apiError.", "")] ?? key;
  };
}

describe("webhookErrorText", () => {
  for (const locale of Object.keys(dictionaries) as Locale[]) {
    it.each(CODES)(`translates %s in ${locale}`, (code) => {
      const text = webhookErrorText(translator(locale), code);
      expect(text).not.toContain("apiError.");
      expect(text).not.toBe(code);
    });
  }

  // The super admin still sees rows written before the codes existed.
  it("keeps any other text", () => {
    expect(webhookErrorText(translator("en"), "HTTP 500: Oops")).toBe("HTTP 500: Oops");
  });
});
