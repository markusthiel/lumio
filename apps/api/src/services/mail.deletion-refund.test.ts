import { describe, expect, it } from "vitest";

import { formatStripeAmount, tmplDeletionCancelled, tmplDeletionRefund } from "./mail.js";
import { MAIL_LOCALES as LOCALES } from "./mail-i18n.js";

const plain = (s: string) => s.replace(/[\u00a0\u202f]|&nbsp;/g, " ");

describe("formatStripeAmount", () => {
  it.each([
    [2900, "eur", "de", "29,00 €"],
    [2900, "eur", "en", "€29.00"],
    [2900, "chf", "it", "29,00 CHF"],
    // Stripe has no smaller unit for these.
    [500, "jpy", "de", "500 ¥"],
    // No decimals either, but Stripe counts them in hundredths.
    [500, "isk", "de", "5 ISK"],
    // Thousandths.
    [5120, "kwd", "de", "5,120 KWD"],
  ] as const)("formats %i %s in %s", (amount, currency, locale, expected) => {
    expect(plain(formatStripeAmount(amount, currency, locale))).toBe(expected);
  });
});

describe("deletion mails and the refund", () => {
  const word = { en: /refund/i, de: /erstatt/i, it: /rimbors/i, fr: /rembours/i, fi: /hyvit/i };

  for (const locale of LOCALES) {
    it(`names the amount in ${locale}`, () => {
      const mail = tmplDeletionRefund({ studioName: "S", locale, refunds: [{ amount: 2900, currency: "eur" }] });
      const amount = plain(formatStripeAmount(2900, "eur", locale));
      expect(plain(mail.text)).toContain(amount);
      expect(plain(mail.html)).toContain(amount);
      expect(mail.text).toMatch(word[locale]);
      expect(mail.text).not.toMatch(/\{\w+\}/);
    });

    it(`says in ${locale} why a studio that was taken back needs a new plan`, () => {
      const mail = (refunded: boolean) =>
        tmplDeletionCancelled({ displayName: "A", studioName: "S", locale, refunded });
      expect(mail(true).text).toMatch(word[locale]);
      expect(mail(true).html).toMatch(word[locale]);
      expect(mail(false).text).not.toMatch(word[locale]);
    });
  }

  it("adds up two refunds of the same currency", () => {
    const mail = tmplDeletionRefund({
      studioName: "S", locale: "de",
      refunds: [{ amount: 1000, currency: "eur" }, { amount: 1900, currency: "eur" }],
    });
    expect(plain(mail.text)).toContain("29,00 €");
  });
});
