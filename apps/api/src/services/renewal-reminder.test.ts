import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  findMany: vi.fn(),
  updateMany: vi.fn(),
  preview: vi.fn(),
  sendMail: vi.fn(),
  logEvent: vi.fn(),
}));
vi.mock("../db.js", () => ({
  prisma: { billingSubscription: { findMany: m.findMany, updateMany: m.updateMany } },
}));
vi.mock("./audit.js", () => ({ logEvent: m.logEvent }));
vi.mock("./tenant.js", () => ({ tenantPublicOrigin: async () => "https://s.lumio.test" }));
vi.mock("./stripe-client.js", () => ({
  isStripeEnabled: () => true,
  getStripe: () => ({ invoices: { createPreview: m.preview } }),
}));
vi.mock("./mail.js", async (original) => ({
  ...(await original<typeof import("./mail.js")>()),
  sendMail: m.sendMail,
}));

import type { MailLocale } from "./mail-i18n.js";
import { tmplRenewalReminder } from "./mail.js";
import { sendRenewalReminders } from "./renewal-reminder.js";

const now = new Date("2027-12-05T10:00:00Z");
const end = new Date("2028-01-01T10:00:00Z");
const sub = (over = {}) => ({
  tenantId: "t1",
  stripeSubscriptionId: "sub_1",
  currentPeriodEnd: end,
  renewalReminderFor: null,
  plan: { name: "Start" },
  tenant: {
    name: "Foto & Co",
    slug: "s",
    customDomain: null,
    users: [{ email: "a@x.de", name: "Kim", locale: "de" }],
  },
  ...over,
});

beforeEach(() => {
  vi.resetAllMocks();
  m.findMany.mockResolvedValue([sub()]);
  m.updateMany.mockResolvedValue({ count: 1 });
  m.preview.mockResolvedValue({ amount_due: 9000, currency: "eur" });
  m.sendMail.mockResolvedValue(true);
});

describe("sendRenewalReminders", () => {
  it("tells the owner the date and the amount", async () => {
    await sendRenewalReminders(now);
    const mail = m.sendMail.mock.calls[0]![0];
    expect(mail.to).toBe("a@x.de");
    expect(mail.text).toContain("90,00");
    expect(mail.text).toContain("Januar 2028");
    expect(mail.text).toContain("https://s.lumio.test/studio/billing");
    expect(m.logEvent).toHaveBeenCalledTimes(1);
  });

  it("only asks for yearly subscriptions that will be charged", async () => {
    await sendRenewalReminders(now);
    expect(m.findMany.mock.calls[0]![0].where).toMatchObject({
      status: "active",
      billingInterval: "yearly",
      cancelAtPeriodEnd: false,
      comped: false,
    });
  });

  it("sends one mail per period, again a year later", async () => {
    m.findMany.mockResolvedValue([sub({ renewalReminderFor: end })]);
    await sendRenewalReminders(now);
    expect(m.sendMail).not.toHaveBeenCalled();
    m.findMany.mockResolvedValue([sub({ renewalReminderFor: new Date("2027-01-01T10:00:00Z") })]);
    await sendRenewalReminders(now);
    expect(m.sendMail).toHaveBeenCalledTimes(1);
  });

  it("does not send if another instance was faster", async () => {
    m.updateMany.mockResolvedValue({ count: 0 });
    await sendRenewalReminders(now);
    expect(m.sendMail).not.toHaveBeenCalled();
  });

  it("tries again later if the mail did not go out", async () => {
    m.sendMail.mockResolvedValue(false);
    await sendRenewalReminders(now);
    expect(m.updateMany.mock.calls[1]![0].data).toEqual({ renewalReminderFor: null });
    expect(m.logEvent).not.toHaveBeenCalled();
  });

  it("waits for the amount, but not for ever", async () => {
    m.preview.mockRejectedValue(new Error("stripe is away"));
    await sendRenewalReminders(now);
    expect(m.sendMail).not.toHaveBeenCalled();
    await sendRenewalReminders(new Date("2027-12-20T10:00:00Z"));
    expect(m.sendMail).toHaveBeenCalledTimes(1);
  });
});

describe.each(["de", "en", "it", "fr", "fi"] as MailLocale[])("the mail (%s)", (locale) => {
  it.each([{ cents: 9000, currency: "EUR" }, null])("is complete (charge: %o)", (charge) => {
    const mail = tmplRenewalReminder({
      displayName: "Kim", studioName: "Foto & Co", planName: "Start",
      renewsAt: end, charge, billingUrl: "https://x.test/studio/billing", locale,
    });
    for (const part of [mail.subject, mail.text, mail.html]) {
      expect(part).toContain("2028");
      expect(part).not.toMatch(/\{\w+\}/);
    }
    expect(mail.html).toContain("Foto &amp; Co");
    expect(/90[.,]00/.test(mail.text)).toBe(charge !== null);
  });
});
