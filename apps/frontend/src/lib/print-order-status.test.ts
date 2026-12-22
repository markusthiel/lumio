import { describe, expect, it } from "vitest";

import { orderStatusKey } from "./print-order-status";

const online = { paymentMode: "stripe_connect", paidAt: null, paymentFailed: false, buyerMail: true };

describe("orderStatusKey", () => {
  it("does not call an online order paid before it is", () => {
    expect(orderStatusKey(online)).toBe("orderPage.paymentConfirming");
    expect(orderStatusKey({ ...online, paymentFailed: true })).toBe("orderPage.paymentFailed");
    expect(orderStatusKey({ ...online, paidAt: "2026-12-22T00:00:00Z" })).toBe(
      "orderPage.paymentReceived"
    );
  });

  it("promises a mail only when there is one", () => {
    expect(orderStatusKey({ ...online, buyerMail: false })).toBe(
      "orderPage.paymentConfirmingNoMail"
    );
    const invoice = { ...online, paymentMode: "offline_invoice" };
    expect(orderStatusKey(invoice)).toBe("orderPage.invoiceComing");
    expect(orderStatusKey({ ...invoice, buyerMail: false })).toBe("orderPage.invoiceNoMail");
  });

  it("knows payment on delivery", () => {
    const cod = { ...online, paymentMode: "cash_on_delivery" };
    expect(orderStatusKey(cod)).toBe("orderPage.payOnDelivery");
    expect(orderStatusKey({ ...cod, paidAt: "x" })).toBe("orderPage.paymentReceived");
  });
});
