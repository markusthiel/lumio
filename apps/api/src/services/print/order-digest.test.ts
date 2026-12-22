import { beforeEach, describe, expect, it, vi } from "vitest";

/** Orders over a mail limit reach the studio in one mail, none is left out. */

const sendMail = vi.hoisted(() => vi.fn());
const sendOrderMails = vi.hoisted(() => vi.fn());
const studioNotifyEnabled = vi.hoisted(() => vi.fn());
const db = vi.hoisted(() => ({ orders: [] as Record<string, unknown>[] }));
vi.mock("../../db.js", () => {
  type Args = { where: { id: { in: string[] } }; take?: number };
  const of = (a: Args) => db.orders.filter((o) => a.where.id.in.includes(o.id as string));
  return {
    prisma: {
      printOrder: {
        findMany: async (a: Args) => of(a).slice(0, a.take),
        count: async (a: Args) => of(a).length,
      },
      user: { findFirst: async () => ({ email: "studio@example.test", locale: "en" }) },
    },
  };
});
vi.mock("../mail.js", async (original) => ({
  ...(await original<typeof import("../mail.js")>()),
  sendMail,
}));
vi.mock("../notifier.js", () => ({ tenantMailBranding: vi.fn() }));
vi.mock("../notifications.js", () => ({ studioNotifyEnabled }));
vi.mock("./orders.js", () => ({ sendOrderMails }));

import { mailWaitingOrders } from "./order-digest.js";

const orders = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `o${i + 1}`,
    tenantId: "t1",
    orderNumber: `P-${i + 1}.`,
    guestName: i === 0 ? "<b>Anna</b>" : "Ben",
    totalCents: 1250,
    currency: "EUR",
  }));
const send = (n: number) => mailWaitingOrders(Array.from({ length: n }, (_, i) => `o${i + 1}`));

beforeEach(() => {
  vi.clearAllMocks();
  studioNotifyEnabled.mockResolvedValue(true);
  db.orders = [];
});

describe("mailWaitingOrders", () => {
  it("lists every order", async () => {
    db.orders = orders(3);
    await send(3);
    expect(sendMail).toHaveBeenCalledTimes(1);
    const mail = sendMail.mock.calls[0][0];
    expect(mail.to).toBe("studio@example.test");
    expect(mail.subject).toBe("3 new print orders");
    for (const part of [mail.text, mail.html]) {
      for (const s of ["P-1.", "P-3.", "€12.50", "/studio/print-shop/orders"]) {
        expect(part).toContain(s);
      }
    }
    expect(mail.html).not.toContain("<b>Anna");
  });

  it("says how many more there are when the mail would get too long", async () => {
    db.orders = orders(60);
    await send(60);
    const { subject, text } = sendMail.mock.calls[0][0];
    expect(subject).toContain("60");
    expect(text).toContain("P-50.");
    expect(text).not.toContain("P-51.");
    expect(text).toContain("10 more");
  });

  it("sends the normal mail for a single one", async () => {
    db.orders = orders(1);
    await send(1);
    expect(sendMail).not.toHaveBeenCalled();
    expect(sendOrderMails).toHaveBeenCalledWith("o1", "created_studio");
  });

  it("respects the studio's settings, and orders that are gone", async () => {
    await send(2);
    db.orders = orders(2);
    studioNotifyEnabled.mockResolvedValue(false);
    await send(2);
    expect(studioNotifyEnabled).toHaveBeenCalledWith("t1", "print_order");
    expect(sendMail).not.toHaveBeenCalled();
  });
});
