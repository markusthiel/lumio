import { describe, expect, it } from "vitest";

import { tmplBillingArchived, tmplSuspensionPurge } from "./mail.js";
import type { MailLocale } from "./mail-i18n.js";

/** What the owner of a studio suspended by billing must learn from the mails. */
const LOCALES: MailLocale[] = ["de", "en", "it", "fr", "fi"];
const purgeDate = new Date(Date.UTC(2027, 2, 15, 12));
const url = "https://lumio.example/studio/billing";
const opts = { displayName: "Kim", studioName: "Foto & Co", purgeDate, billingUrl: url };

describe.each(LOCALES)("mails before the deletion (%s)", (locale) => {
  it.each([false, true])("name the date, what is deleted and the way out (final: %s)", (final) => {
    const mail = tmplSuspensionPurge({ ...opts, final, locale });
    for (const part of [mail.text, mail.html]) {
      expect(part).toContain("2027");
      expect(part).toContain(url);
      expect(part).toContain("Kim");
      expect(part).not.toMatch(/\{\w+\}/);
    }
    expect(mail.subject).toContain("Foto & Co");
    expect(mail.subject).toContain("2027");
    expect(mail.text.match(/•/g)).toHaveLength(4);
    expect(mail.html).toContain("Foto &amp; Co");
  });

  it("the second differs from the first", () => {
    expect(tmplSuspensionPurge({ ...opts, final: true, locale }).subject).not.toBe(
      tmplSuspensionPurge({ ...opts, final: false, locale }).subject
    );
  });
});

it("the archive mail does not promise the deletion on an exact day", () => {
  const { text } = tmplBillingArchived({
    displayName: null, studioName: "S", purgeDate, reactivateUrl: url, locale: "en",
  });
  expect(text).toContain("deleted after that");
  expect(text).not.toContain("on that day");
});
