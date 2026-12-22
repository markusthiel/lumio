import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** createOrder() / priceCart(): order numbers and which errors a visitor
 *  may read. */

const printOrderCreate = vi.hoisted(() => vi.fn());
const shippingMethod = vi.hoisted(() => ({
  value: {} as Record<string, unknown> | null,
}));

vi.mock("../../db.js", () => {
  const prisma = {
    $transaction: async (run: (tx: unknown) => unknown) => run(prisma),
    // lockOrderableFiles(): the photo is still there.
    $queryRaw: async () => [{ id: "f1" }],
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
    shippingMethod: { findFirst: vi.fn(async () => shippingMethod.value) },
    printOrder: {
      create: printOrderCreate,
      findUnique: vi.fn().mockResolvedValue(null),
    },
  };
  return { prisma };
});
vi.mock("./shop.js", () => ({
  getInvoiceSettings: vi.fn().mockResolvedValue({
    country: "DE",
    taxIdMode: "off",
    taxIdFormat: null,
  }),
}));
vi.mock("./customer-data.js", async (orig) => ({
  ...(await orig<typeof import("./customer-data.js")>()),
  normalizeCheckoutCustomer: () => ({ guestName: "Erika", guestPhone: "1" }),
  requirePhoneForDelivery: () => undefined,
}));

import { CartError } from "./order-error.js";
import { createOrder, priceCart } from "./orders.js";

const address = { street: "s", postalCode: "1", city: "c", countryCode: "DE" };
const input = {
  tenantId: "t1",
  galleryId: "g1",
  items: [{ variantId: "v1", fileId: "f1", quantity: 1 }],
  shippingMethodId: "s1",
  guestFirstName: "Erika",
  guestLastName: "Mustermann",
  guestEmail: "erika@example.com",
  customerAddress: address,
  shippingAddress: address,
  paymentMode: "offline_invoice" as const,
};

const uniqueViolation = (target: string) =>
  new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: "test",
    meta: { target: [target] },
  });

beforeEach(() => {
  printOrderCreate.mockReset().mockResolvedValue({ id: "order-1" });
  shippingMethod.value = {
    priceCents: 500,
    freeShippingThresholdCents: null,
    isPickup: false,
    countries: [],
  };
});

describe("order number", () => {
  it("has a random part of 40 bits and fits the lookup route", async () => {
    const { orderNumber } = await createOrder(input);
    expect(orderNumber).toMatch(/^LP-\d{8}-[0-9A-F]{10}$/);
    expect(orderNumber.length).toBeLessThanOrEqual(40);
  });

  it("is drawn again when it is already taken", async () => {
    printOrderCreate.mockRejectedValueOnce(uniqueViolation("orderNumber"));
    const { orderNumber } = await createOrder(input);
    const tried = printOrderCreate.mock.calls.map((c) => c[0].data.orderNumber);
    expect(tried).toHaveLength(2);
    expect(tried[0]).not.toBe(tried[1]);
    expect(orderNumber).toBe(tried[1]);
  });

  it("gives up after a few attempts and does not retry other errors", async () => {
    printOrderCreate.mockRejectedValue(uniqueViolation("orderNumber"));
    await expect(createOrder(input)).rejects.toThrow("Unique constraint");
    expect(printOrderCreate).toHaveBeenCalledTimes(3);

    printOrderCreate.mockClear().mockRejectedValue(uniqueViolation("other"));
    await expect(createOrder(input)).rejects.toThrow("Unique constraint");
    expect(printOrderCreate).toHaveBeenCalledTimes(1);
  });
});

describe("errors a visitor may read", () => {
  it("marks a cart that cannot be sold as such", async () => {
    shippingMethod.value = null;
    await expect(priceCart(input)).rejects.toBeInstanceOf(CartError);
    await expect(
      priceCart({ ...input, items: [{ ...input.items[0], fileId: "other" }, input.items[0]] })
    ).rejects.toMatchObject({ code: "photo_unavailable" });
  });
});

describe("delivery country", () => {
  const unsupported = expect.objectContaining({ code: "shipping_country_unsupported" });

  it("refuses an order to a country the method does not serve", async () => {
    shippingMethod.value!.countries = ["DE", "AT"];
    await expect(
      createOrder({ ...input, shippingAddress: { ...address, countryCode: "US" } })
    ).rejects.toEqual(unsupported);
    expect(printOrderCreate).not.toHaveBeenCalled();
    await expect(
      createOrder({ ...input, shippingAddress: { ...address, countryCode: "AT" } })
    ).resolves.toBeTruthy();
  });

  it("looks at the delivery address, not at the home address", async () => {
    shippingMethod.value!.countries = ["DE"];
    await expect(
      createOrder({ ...input, customerAddress: { ...address, countryCode: "US" } })
    ).resolves.toBeTruthy();
  });

  it("serves every country without a list, and has no country for pickup", async () => {
    await expect(priceCart({ ...input, shippingCountry: "US" })).resolves.toBeTruthy();
    Object.assign(shippingMethod.value!, { isPickup: true, countries: ["DE"] });
    await expect(priceCart({ ...input, shippingCountry: "US" })).resolves.toBeTruthy();
    await expect(createOrder({ ...input, shippingAddress: null })).resolves.toBeTruthy();
  });

  it("checks the preview too, once the country is known", async () => {
    shippingMethod.value!.countries = ["de"];
    await expect(priceCart({ ...input, shippingCountry: "US" })).rejects.toEqual(unsupported);
    await expect(priceCart({ ...input, shippingCountry: "DE" })).resolves.toBeTruthy();
    await expect(priceCart(input)).resolves.toBeTruthy();
  });
});
