import { beforeEach, describe, expect, it, vi } from "vitest";

import { hashConfirmationToken } from "./confirmation-token.js";

/**
 * createOrder() gives every order a confirmation token: the plain token goes
 * back to the caller (the buyer's checkout), only its hash is stored (#134).
 */

const printOrderCreate = vi.hoisted(() => vi.fn());

vi.mock("../../db.js", () => {
  const prisma = {
    tenantPrintShopConfig: {
      findUnique: vi.fn().mockResolvedValue({
        enabled: true,
        applicationFeeBpsOverride: null,
        defaultVatBps: 1900,
        vatHandling: "inclusive",
        currency: "EUR",
      }),
    },
    billingSubscription: { findFirst: vi.fn().mockResolvedValue(null) },
    printProductVariant: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: "v1",
          priceCents: 1000,
          priceTiers: [],
          finishOptions: [],
          printProduct: { vatBpsOverride: null },
        },
      ]),
      findUnique: vi.fn().mockResolvedValue({
        id: "v1",
        printProduct: { providerKey: "manual_self_print" },
      }),
    },
    file: { findMany: vi.fn().mockResolvedValue([{ id: "f1" }]) },
    shippingMethod: {
      findFirst: vi.fn().mockResolvedValue({
        priceCents: 0,
        freeShippingThresholdCents: null,
        isPickup: true,
      }),
    },
    printOrder: {
      create: printOrderCreate,
      // sendOrderMails() runs in the background; nothing to send here.
      findUnique: vi.fn().mockResolvedValue(null),
    },
    // Locks the ordered photos.
    $queryRaw: vi.fn().mockResolvedValue([{ id: "f1" }]),
    $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  return { prisma };
});
vi.mock("./shop.js", () => ({ getInvoiceSettings: vi.fn().mockResolvedValue({}) }));
vi.mock("./customer-data.js", () => ({
  normalizeCheckoutCustomer: () => ({
    guestName: "Erika Mustermann",
    guestFirstName: "Erika",
    guestLastName: "Mustermann",
    guestPhone: null,
    guestTaxCode: null,
    customerAddress: { street: "s", postalCode: "1", city: "c", countryCode: "DE" },
    invoiceRequested: false,
    invoiceKind: null,
    invoiceName: null,
    invoiceVatNumber: null,
    invoiceTaxCode: null,
    invoiceEAddress: null,
    billingAddress: null,
  }),
  requirePhoneForDelivery: () => undefined,
}));

import { createOrder } from "./orders.js";

beforeEach(() => {
  printOrderCreate.mockReset().mockResolvedValue({ id: "order-1" });
});

async function create() {
  return createOrder({
    tenantId: "t1",
    galleryId: "g1",
    items: [{ variantId: "v1", fileId: "f1", quantity: 1 }],
    shippingMethodId: "s1",
    guestFirstName: "Erika",
    guestLastName: "Mustermann",
    guestEmail: "erika@example.com",
    customerAddress: { street: "s", postalCode: "1", city: "c", countryCode: "DE" },
    shippingAddress: null,
    paymentMode: "offline_invoice",
  } as Parameters<typeof createOrder>[0]);
}

describe("createOrder confirmation token", () => {
  it("returns a token and stores only its hash", async () => {
    const created = await create();
    expect(created.confirmationToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const data = printOrderCreate.mock.calls[0][0].data;
    expect(data.confirmationTokenHash).toBe(
      hashConfirmationToken(created.confirmationToken)
    );
    expect(JSON.stringify(data)).not.toContain(created.confirmationToken);
  });

  it("uses a new token for every order", async () => {
    const a = await create();
    const b = await create();
    expect(a.confirmationToken).not.toBe(b.confirmationToken);
  });
});
