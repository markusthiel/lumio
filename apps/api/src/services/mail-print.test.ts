import { describe, it, expect, vi, beforeEach } from "vitest";
import { MAIL_LOCALES } from "./mail-i18n.js";

vi.mock("../config.js", () => ({
  config: {
    DEFAULT_MAIL_LOCALE: "de",
    MAIL_FOOTER_TEXT: undefined,
    MAIL_FOOTER_URL: undefined,
    PUBLIC_URL: "https://example.test",
    LOG_LEVEL: "silent",
    NODE_ENV: "test",
  },
}));

const order = (paymentMode: string) => ({
  id: "o1",
  orderNumber: "P-1001",
  totalCents: 4500,
  currency: "EUR",
  paymentMode,
  guestEmail: "anna@example.test",
  guestName: "Anna Rossi",
  shippingAddress: null,
  guestNote: null,
  trackingNumber: null,
  trackingCarrier: null,
  trackingUrl: null,
  items: [
    {
      quantity: 1,
      unitPriceCents: 3000,
      totalPriceCents: 3000,
      printProductVariant: { name: "Fine Art", widthMm: 200, heightMm: 300 },
      file: { id: "f1", filename: "a.jpg" },
    },
  ],
  shippingMethod: null,
  subtotalCents: 3000,
  shippingCents: 1500,
  taxCents: 0,
});

const load = () => import("./mail-print.js");

describe("print order mails", () => {
  beforeEach(() => vi.resetModules());

  it("order-received mail does not claim the payment arrived", async () => {
    const { tmplPrintOrderConfirmGuest } = await load();
    const m = tmplPrintOrderConfirmGuest({
      studioName: "Studio X",
      supportEmail: "hi@studio.test",
      order: order("stripe_connect"),
      locale: "it",
    });
    expect(m.text).toContain("P-1001");
    expect(m.text).toContain("Non appena il tuo pagamento è arrivato");
    expect(m.text).not.toContain("Stiamo preparando il tuo ordine");
  });

  it("order-received mail for an offline invoice mentions the invoice", async () => {
    const { tmplPrintOrderConfirmGuest } = await load();
    const m = tmplPrintOrderConfirmGuest({
      studioName: "Studio X",
      supportEmail: "",
      order: order("offline_invoice"),
      locale: "en",
    });
    expect(m.text).toContain("will send you an invoice");
  });

  it("order mail after an online payment has the items and the payment", async () => {
    const { tmplPrintOrderConfirmGuest } = await load();
    const m = tmplPrintOrderConfirmGuest({
      studioName: "Studio X",
      supportEmail: "",
      order: order("stripe_connect"),
      paid: true,
      locale: "en",
    });
    for (const part of [m.text, m.html]) {
      expect(part).toContain("Fine Art");
      expect(part).toContain("we have received your payment for order P-1001");
      expect(part).toContain("preparing your order for production");
      expect(part).not.toContain("Once your payment has reached");
    }
  });

  it("order mail for payment on delivery does not wait for an online payment", async () => {
    const { tmplPrintOrderConfirmGuest } = await load();
    for (const locale of MAIL_LOCALES) {
      const m = tmplPrintOrderConfirmGuest({
        studioName: "Studio X",
        supportEmail: "",
        order: order("cash_on_delivery"),
        locale,
      });
      const online = tmplPrintOrderConfirmGuest({
        studioName: "Studio X",
        supportEmail: "",
        order: order("stripe_connect"),
        locale,
      });
      expect(m.text).not.toBe(online.text);
    }
  });

  it("paid mail confirms the payment and the production start", async () => {
    const { tmplPrintOrderPaidGuest } = await load();
    const m = tmplPrintOrderPaidGuest({
      studioName: "Studio X",
      supportEmail: "",
      order: order("stripe_connect"),
      locale: "en",
    });
    expect(m.subject).toBe("Payment received for your order P-1001");
    expect(m.text).toContain("we have received your payment");
    expect(m.html).toContain("P-1001");
  });

  it("paid-on-delivery mail does not say the order goes into production", async () => {
    const { tmplPrintOrderPaidGuest } = await load();
    const m = tmplPrintOrderPaidGuest({
      studioName: "Studio X",
      supportEmail: "",
      order: order("cash_on_delivery"),
      locale: "en",
    });
    expect(m.text).toContain("we have received your payment");
    expect(m.text).not.toContain("production");
    expect(m.html).not.toContain("production");
  });

  it("paid mail exists in every locale", async () => {
    const { tmplPrintOrderPaidGuest } = await load();
    for (const locale of MAIL_LOCALES) {
      const m = tmplPrintOrderPaidGuest({
        studioName: "Studio X",
        supportEmail: "",
        order: order("stripe_connect"),
        locale,
      });
      expect(m.subject).toContain("P-1001");
      expect(m.subject).not.toContain("{");
    }
  });

  it("studio mail flags the payment as still pending", async () => {
    const { tmplPrintOrderNotifyStudio } = await load();
    const m = tmplPrintOrderNotifyStudio({
      studioName: "Studio X",
      order: order("stripe_connect"),
      baseUrl: "https://example.test",
      locale: "de",
    });
    expect(m.text).toContain("Zahlung ausstehend");
    expect(m.text).toContain("/studio/print-shop/orders/o1");
  });

  it("studio mail sent at payment says the order is paid", async () => {
    const { tmplPrintOrderNotifyStudio } = await load();
    const m = tmplPrintOrderNotifyStudio({
      studioName: "Studio X",
      order: order("stripe_connect"),
      baseUrl: "https://example.test",
      locale: "en",
      paid: true,
    });
    expect(m.text).toContain("Online (Stripe) — paid");
    expect(m.text).not.toContain("payment pending");
  });

  it("late-payment mail says so in every locale, without calling it a new order", async () => {
    const { tmplPrintOrderNotifyStudio } = await load();
    const subjects = new Set<string>();
    for (const locale of MAIL_LOCALES) {
      const opts = {
        studioName: "Studio X",
        order: order("cash_on_delivery"),
        baseUrl: "https://example.test",
        locale,
      };
      const m = tmplPrintOrderNotifyStudio({ ...opts, latePayment: true });
      expect(m.subject).toContain("P-1001");
      expect(m.subject).not.toBe(tmplPrintOrderNotifyStudio(opts).subject);
      expect(m.text).toContain("Stripe");
      expect(m.text).toContain("/studio/print-shop/orders/o1");
      subjects.add(m.subject);
    }
    expect(subjects.size).toBe(MAIL_LOCALES.length);
  });
});
