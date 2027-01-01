import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  findMany: vi.fn(), updateMany: vi.fn(), list: vi.fn(), retrieve: vi.fn(),
  sendMail: vi.fn(), logEvent: vi.fn(),
}));
vi.mock("../db.js", () => ({
  prisma: { billingSubscription: { findMany: m.findMany, updateMany: m.updateMany } },
}));
vi.mock("./audit.js", () => ({ logEvent: m.logEvent }));
vi.mock("./tenant.js", () => ({ tenantPublicOrigin: async () => "https://s.lumio.test" }));
vi.mock("./stripe-client.js", () => ({
  isStripeEnabled: () => true,
  getStripe: () => ({ invoices: { list: m.list, retrieve: m.retrieve } }),
}));
vi.mock("./mail.js", async (original) => ({
  ...(await original<typeof import("./mail.js")>()),
  sendMail: m.sendMail,
}));

import type { MailLocale } from "./mail-i18n.js";
import { tmplPaymentFailed } from "./mail.js";
import { dueMail, sendPaymentFailedMails, usableUntil } from "./payment-failed-mail.js";

const since = new Date("2027-01-17T10:00:00Z");
const after = (days: number, hours = 0) =>
  new Date(since.getTime() + (days * 24 + hours) * 3_600_000);
const phase = (over = {}) => ({
  pastDueSince: since,
  currentPeriodEnd: after(31),
  paymentFailedMailedAt: null as Date | null,
  paymentFailedReminderMailedAt: null as Date | null,
  ...over,
});
const sub = (over = {}) => ({
  ...phase(),
  tenantId: "t1",
  stripeSubscriptionId: "sub_1",
  tenant: {
    name: "Foto & Co", slug: "s", customDomain: null,
    users: [{ email: "a@x.de", name: "Kim", locale: "de" }],
  },
  ...over,
});
const invoice = (intent = "requires_payment_method") => ({
  id: "in_1", status: "open", amount_remaining: 900, currency: "eur",
  payments: { data: [{ payment: { payment_intent: { status: intent } } }] },
});

beforeEach(() => {
  vi.resetAllMocks();
  m.findMany.mockResolvedValue([sub()]);
  m.updateMany.mockResolvedValue({ count: 1 });
  m.list.mockResolvedValue({ data: [invoice()] });
  m.retrieve.mockResolvedValue(invoice());
  m.sendMail.mockResolvedValue(true);
});

describe("which mail is due", () => {
  it("waits an hour with the first one", () => {
    expect(dueMail(phase(), after(0, 0.5))).toBeNull();
    expect(dueMail(phase(), after(0, 1))).toBe("first");
  });
  it("reminds once, a week before the studio is locked", () => {
    const first = { paymentFailedMailedAt: after(0, 2) };
    expect(dueMail(phase(first), after(22))).toBeNull();
    expect(dueMail(phase(first), after(23))).toBe("reminder");
    expect(dueMail(phase({ ...first, paymentFailedReminderMailedAt: after(23) }), after(25))).toBeNull();
    expect(dueMail(phase(first), after(30))).toBeNull();
  });
  it("leaves days between both if the first one was late", () => {
    expect(dueMail(phase({ paymentFailedMailedAt: after(25) }), after(26))).toBeNull();
    expect(dueMail(phase({ paymentFailedMailedAt: after(25) }), after(28))).toBe("reminder");
  });
  it("starts over with the next failure", () => {
    expect(dueMail(phase({ paymentFailedMailedAt: after(-60) }), after(1))).toBe("first");
  });
  it("never names a day after the end of a short month", () => {
    expect(usableUntil(since, after(28))).toEqual(after(28));
    expect(usableUntil(since, after(365))).toEqual(after(30));
    expect(usableUntil(since, after(-1))).toEqual(after(30));
    expect(usableUntil(since, null)).toEqual(after(30));
  });
});

describe("sendPaymentFailedMails", () => {
  const now = after(0, 2);

  it("tells the owner the amount and the date", async () => {
    await sendPaymentFailedMails(now);
    const mail = m.sendMail.mock.calls[0]![0];
    expect(mail.to).toBe("a@x.de");
    expect(mail.text).toContain("9,00");
    expect(mail.text).toContain("16. Februar 2027");
    expect(mail.text).toContain("https://s.lumio.test/studio/billing");
    expect(m.logEvent).toHaveBeenCalledTimes(1);
  });
  it("sends nothing if it is paid by now", async () => {
    m.list.mockResolvedValue({ data: [] });
    await sendPaymentFailedMails(now);
    expect(m.sendMail).not.toHaveBeenCalled();
    expect(m.updateMany).not.toHaveBeenCalled();
  });
  it("sends nothing while a direct debit is on its way", async () => {
    m.retrieve.mockResolvedValue(invoice("processing"));
    await sendPaymentFailedMails(now);
    expect(m.sendMail).not.toHaveBeenCalled();
  });
  it("does not send if another instance was faster, or Stripe cannot be asked", async () => {
    m.updateMany.mockResolvedValue({ count: 0 });
    await sendPaymentFailedMails(now);
    m.list.mockRejectedValue(new Error("stripe is away"));
    await sendPaymentFailedMails(now);
    expect(m.sendMail).not.toHaveBeenCalled();
  });
  it("tries again later if the mail did not go out", async () => {
    m.sendMail.mockResolvedValue(false);
    await sendPaymentFailedMails(now);
    expect(m.updateMany.mock.calls[1]![0].data).toEqual({ paymentFailedMailedAt: null });
    expect(m.logEvent).not.toHaveBeenCalled();
  });
});

describe.each(["de", "en", "it", "fr", "fi"] as MailLocale[])("the mail (%s)", (locale) => {
  it.each([false, true])("is complete (reminder: %s)", (reminder) => {
    const mail = tmplPaymentFailed({
      displayName: "Kim", studioName: "Foto & Co", reminder,
      open: { cents: 900, currency: "EUR" }, until: after(30),
      billingUrl: "https://x.test/studio/billing", locale,
    });
    for (const part of [mail.text, mail.html]) {
      expect(part).toContain("2027");
      expect(part).toMatch(/9[.,]00/);
      expect(part).toContain("https://x.test/studio/billing");
      expect(part).not.toMatch(/\{\w+\}/);
    }
    expect(mail.html).toContain("Foto &amp; Co");
  });
});
