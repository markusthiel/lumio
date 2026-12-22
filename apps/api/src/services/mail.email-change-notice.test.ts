import { describe, expect, it } from "vitest";

import { tmplEmailChangeNotice } from "./mail.js";
import type { MailLocale } from "./mail-i18n.js";

/**
 * The notice goes to the old address. Whoever did not request the change
 * needs to know how to stop it: a password change or the cancel button on
 * the account page. The button label is the one shown in the studio
 * (account.cancelChange in the frontend dictionaries).
 */
const EXPECTED: Record<MailLocale, RegExp[]> = {
  en: [/cancels the pending change/i, /account page/i],
  de: [/ausstehenden Wechsel/i, /Kontoseite/i],
  it: [/modifica in sospeso/i, /pagina dell'account/i],
  fi: [/odottava/i, /tilisivu/i],
  fr: [/changement en attente/i, /page de votre compte/i],
};

describe("tmplEmailChangeNotice", () => {
  for (const locale of Object.keys(EXPECTED) as MailLocale[]) {
    it(`says in ${locale} how to cancel the change, in text and html`, () => {
      const mail = tmplEmailChangeNotice({
        displayName: "A",
        tenantName: "Studio",
        newEmail: "new@example.com",
        locale,
      });
      const html = mail.html.replace(/&#39;|&#x27;|&apos;/g, "'");
      for (const re of EXPECTED[locale]) {
        expect(mail.text).toMatch(re);
        expect(html).toMatch(re);
      }
    });
  }
});
