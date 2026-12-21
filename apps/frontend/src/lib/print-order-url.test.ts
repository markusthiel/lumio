import { describe, expect, it } from "vitest";
import { printOrderConfirmationPath } from "./print-order-url";
import { dictionaries } from "./i18n/dict";

describe("printOrderConfirmationPath", () => {
  it("puts the confirmation token into the URL (#134)", () => {
    expect(printOrderConfirmationPath("wedding", "LP-20261221-AB12", "tok_en-123")).toBe(
      "/g/wedding/print-shop/order/LP-20261221-AB12?token=tok_en-123"
    );
  });

  it("encodes every part", () => {
    expect(printOrderConfirmationPath("a b", "LP/1", "x+y=")).toBe(
      "/g/a%20b/print-shop/order/LP%2F1?token=x%2By%3D"
    );
  });
});

describe("order page texts for links without a token", () => {
  const keys = [
    "lookupTitle",
    "lookupIntro",
    "lookupEmailLabel",
    "lookupSubmit",
    "lookupFailed",
    "lookupTooMany",
  ] as const;

  it.each(Object.keys(dictionaries))("exist in %s", (locale) => {
    const page = dictionaries[locale as keyof typeof dictionaries].orderPage as Record<
      string,
      string
    >;
    for (const k of keys) {
      expect(page[k], `${locale}.orderPage.${k}`).toBeTruthy();
    }
  });
});
