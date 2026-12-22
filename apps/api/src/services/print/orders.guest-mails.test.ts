import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  addOrder,
  eventsOf,
  resetPaymentFakes,
  store,
} from "../../../test/print-payment-fakes.js";

/**
 * Which mails a buyer gets. The address of an order is unverified, so an
 * online order writes to it only once it is paid; the mail after the payment
 * then carries the whole order.
 */

const templates = vi.hoisted(() => ({
  tmplPrintOrderConfirmGuest: vi.fn(() => ({ subject: "order" })),
  tmplPrintOrderPaidGuest: vi.fn(() => ({ subject: "paid" })),
  tmplPrintOrderNotifyStudio: vi.fn(() => ({ subject: "studio" })),
  tmplPrintOrderShippedGuest: vi.fn(),
  tmplPrintOrderReadyForPickupGuest: vi.fn(),
}));
const canSendExternalMail = vi.hoisted(() => vi.fn());
vi.mock("../outbound-mail-gate.js", () => ({ canSendExternalMail }));
const mayMailNow = vi.hoisted(() => vi.fn());
vi.mock("../mail-cooldown.js", () => ({ mayMailNow }));
const sendMail = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock("../../db.js", async () => {
  const { fakePrisma, store } = await import("../../../test/print-payment-fakes.js");
  const order = fakePrisma.printOrder;
  const prisma = {
    ...fakePrisma,
    $transaction: async (run: (tx: unknown) => unknown) => run(prisma),
    $queryRaw: async () => [{ id: "f1" }],
    printOrder: {
      ...order,
      // sendOrderMails() reads the order with its relations.
      findUnique: async (args: { where: { id: string }; include?: unknown }) => {
        const row = await order.findUnique(args);
        return row && args.include
          ? {
              ...row,
              items: [],
              tenant: { name: "Studio" },
            }
          : row;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const { events, items: _items, ...row } = data as Record<string, unknown> & {
          events: { create: Record<string, unknown>[] };
        };
        store.orders.push({ id: "o1", stripePaymentIntentId: null, paidAt: null, ...row });
        store.events.push(...events.create.map((e) => ({ printOrderId: "o1", ...e })));
        return { id: "o1" };
      },
    },
    tenantPrintShopConfig: {
      findUnique: async () => ({ enabled: true, vatHandling: "inclusive", currency: "EUR" }),
    },
    billingSubscription: { findFirst: async () => null },
    printProductVariant: {
      findMany: async () => [
        { id: "v1", priceCents: 1000, priceTiers: [], finishOptions: [] },
      ],
      findUnique: async () => ({ printProduct: { providerKey: "manual_self_print" } }),
    },
    file: { findMany: async () => [{ id: "f1" }] },
    shippingMethod: { findFirst: async () => ({ priceCents: 0, isPickup: true, countries: [] }) },
    user: { findFirst: async () => ({ email: "studio@example.test", locale: "en" }) },
  };
  return { prisma };
});
vi.mock("../mail-print.js", () => templates);
vi.mock("../mail.js", () => ({ sendMail }));
vi.mock("../notifications.js", () => ({ studioNotifyEnabled: async () => true }));
vi.mock("../notifier.js", () => ({ tenantMailBranding: vi.fn() }));
vi.mock("../mail-i18n.js", () => ({
  tenantMailLocale: vi.fn().mockResolvedValue("en"),
  instanceMailLocale: () => "en",
  normalizeLocale: () => "en",
}));
vi.mock("../queue.js", () => ({
  enqueue: vi.fn().mockResolvedValue(undefined),
  Queues: { FILE_PROCESSING: "file" },
}));
vi.mock("./payment.js", () => ({ cancelPaymentIntentForOrder: vi.fn().mockResolvedValue(null) }));
vi.mock("./shop.js", () => ({ getInvoiceSettings: vi.fn() }));
vi.mock("./customer-data.js", async (orig) => ({
  ...(await orig<typeof import("./customer-data.js")>()),
  normalizeCheckoutCustomer: () => ({ guestName: "Erika" }),
  requirePhoneForDelivery: () => undefined,
}));

import { createOrder, sendOrderMails, transitionOrder } from "./orders.js";

const place = (paymentMode: "stripe_connect" | "offline_invoice", over: object = {}) =>
  createOrder({
    tenantId: "t1",
    galleryId: "g1",
    items: [{ variantId: "v1", fileId: "f1", quantity: 1 }],
    shippingMethodId: "s1",
    guestEmail: "buyer@example.test",
    shippingAddress: null,
    paymentMode,
    ...over,
  } as Parameters<typeof createOrder>[0]);
/** The mails go out in the background. */
const settle = () => new Promise((r) => setTimeout(r, 20));
const mails = () => sendMail.mock.calls.map(([m]) => m);
/** Subjects of the mails to the buyer, and of those to the studio. */
const subjects = () =>
  mails().filter((m) => m.to === "buyer@example.test").map((m) => m.subject);
const studioMails = () => mails().filter((m) => m.to === "studio@example.test");

beforeEach(() => {
  resetPaymentFakes();
  vi.clearAllMocks();
  canSendExternalMail.mockResolvedValue(true);
  mayMailNow.mockResolvedValue(true);
});

describe("mails to the buyer", () => {
  it("offline invoice: the order at once, the payment later", async () => {
    await place("offline_invoice");
    await settle();
    expect(subjects()).toEqual(["order"]);
    expect(eventsOf("mails_sent_created")).toHaveLength(1);

    await transitionOrder("o1", { type: "mark_paid", actor: "studio", paymentReference: "r" });
    await settle();
    expect(subjects()).toEqual(["order", "paid"]);
  });

  it("online: nothing before the payment, then one mail with the order", async () => {
    await place("stripe_connect");
    await settle();
    expect(subjects()).toEqual([]);
    expect(eventsOf("mails_sent_created")).toHaveLength(0);

    await sendOrderMails("o1", "paid");
    expect(subjects()).toEqual(["order"]);
    expect(templates.tmplPrintOrderConfirmGuest).toHaveBeenCalledWith(
      expect.objectContaining({ paid: true })
    );
  });

  it("online, payment found late: the buyer still gets the order once", async () => {
    await place("stripe_connect");
    await sendOrderMails("o1", "paid_studio");
    expect(subjects()).toEqual(["order"]);
  });

  it("online, then accepted for payment on delivery: the order goes out then", async () => {
    await place("stripe_connect");
    await transitionOrder("o1", { type: "approve_cod", actor: "studio" });
    await settle();
    expect(subjects()).toEqual(["order"]);
    await transitionOrder("o1", {
      type: "collect_payment",
      actor: "studio",
      paymentMethod: "cash",
    });
    await settle();
    expect(subjects()).toEqual(["order", "paid"]);
  });

  // Orders from before the update: the older ones have no marker for the
  // mail they got.
  it.each([[true], [false]])("older orders are not confirmed again (marker: %s)", async (marker) => {
    addOrder();
    store.events.push({
      printOrderId: "o1",
      eventType: "created",
      data: { paymentMode: "stripe_connect" },
    });
    if (marker) store.events.push({ printOrderId: "o1", eventType: "mails_sent_created" });
    await sendOrderMails("o1", "paid_studio");
    expect(subjects()).toEqual([]);
    await sendOrderMails("o1", "paid");
    expect(subjects()).toEqual(["paid"]);
    sendMail.mockClear();
    await transitionOrder("o1", { type: "approve_cod", actor: "studio" });
    await settle();
    expect(subjects()).toEqual([]);
  });

  it("over a limit: the studio hears of the order, the buyer once it is paid", async () => {
    await place("offline_invoice", { withholdBuyerMail: true });
    await settle();
    expect(studioMails()).toHaveLength(1);
    expect(subjects()).toEqual([]);
    expect(eventsOf("mails_sent_created")).toHaveLength(0);

    await transitionOrder("o1", { type: "mark_paid", actor: "studio", paymentReference: "r" });
    await settle();
    expect(subjects()).toEqual(["order"]);
    expect(templates.tmplPrintOrderConfirmGuest).toHaveBeenCalledWith(
      expect.objectContaining({ paid: true })
    );
  });

  it("studio without a verified card: no mail to the buyer at any step", async () => {
    canSendExternalMail.mockResolvedValue(false);
    await place("offline_invoice");
    await settle();
    expect(studioMails()).toHaveLength(1);
    await transitionOrder("o1", { type: "approve_cod", actor: "studio" });
    for (const trigger of ["created", "paid", "paid_studio", "shipped", "ready_for_pickup"] as const) {
      await sendOrderMails("o1", trigger);
    }
    await settle();
    expect(subjects()).toEqual([]);
    expect(eventsOf("mails_sent_created")).toHaveLength(0);

    // With a card the buyer gets the whole order with the payment.
    canSendExternalMail.mockResolvedValue(true);
    await sendOrderMails("o1", "paid");
    expect(subjects()).toEqual(["order"]);
  });

  it("over a limit: further orders reach the studio in one mail", async () => {
    mayMailNow.mockResolvedValue(false);
    await place("offline_invoice", { withholdBuyerMail: true });
    await settle();
    expect(mayMailNow).toHaveBeenCalledWith("order", "g1", "o1");
    expect(mails()).toEqual([]);
    mayMailNow.mockClear();
    await place("offline_invoice");
    await settle();
    expect(mayMailNow).not.toHaveBeenCalled();
    expect(studioMails()).toHaveLength(1);
  });
});
