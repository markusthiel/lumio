import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A photo can be ordered only while it is ready and visible. priceCart()
 * says so early; what counts is the check inside the order transaction,
 * which locks the rows so a parallel delete or reject cannot take the original
 * away from a new order.
 */

const h = vi.hoisted(() => ({
  files: [] as Array<{ id: string; status: string; publicVisibility: string }>,
  /** Runs after pricing, right before the order transaction. */
  beforeTransaction: null as (() => void) | null,
  inTransaction: false,
  lockSql: "",
  create: vi.fn(),
}));

const orderable = (f: { status: string; publicVisibility: string }) =>
  f.status === "ready" && f.publicVisibility === "visible";

vi.mock("../../db.js", () => {
  const prisma = {
    tenantPrintShopConfig: {
      findUnique: async () => ({
        enabled: true,
        applicationFeeBpsOverride: null,
        defaultVatBps: 1900,
        vatHandling: "inclusive",
        currency: "EUR",
      }),
    },
    billingSubscription: { findFirst: async () => null },
    printProductVariant: {
      findMany: async () => [
        {
          id: "v1",
          priceCents: 1000,
          priceTiers: [],
          finishOptions: [],
          printProduct: { vatBpsOverride: null },
        },
      ],
      findUnique: async () => ({
        id: "v1",
        printProduct: { providerKey: "manual_self_print" },
      }),
    },
    file: {
      findMany: async ({
        where,
      }: {
        where: { id: { in: string[] }; status?: string; publicVisibility?: string };
      }) =>
        h.files.filter(
          (f) =>
            where.id.in.includes(f.id) &&
            (!where.status || f.status === where.status) &&
            (!where.publicVisibility || f.publicVisibility === where.publicVisibility)
        ),
    },
    shippingMethod: {
      findFirst: async () => ({
        priceCents: 0,
        freeShippingThresholdCents: null,
        isPickup: true,
      }),
    },
    printOrder: {
      create: async (args: unknown) => {
        h.create({ inTransaction: h.inTransaction, args });
        return { id: "order-1" };
      },
      findUnique: async () => null,
    },
    $queryRaw: async (sql: TemplateStringsArray, ids: string[]) => {
      h.lockSql = sql.join("?");
      return h.files.filter((f) => ids.includes(f.id) && orderable(f)).map(({ id }) => ({ id }));
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      h.beforeTransaction?.();
      h.inTransaction = true;
      try {
        return await fn(prisma);
      } finally {
        h.inTransaction = false;
      }
    },
  };
  return { prisma };
});
vi.mock("./shop.js", () => ({ getInvoiceSettings: async () => ({}) }));
vi.mock("./customer-data.js", async (original) => ({
  ...(await original<typeof import("./customer-data.js")>()),
  normalizeCheckoutCustomer: () => ({ guestName: "E", guestPhone: null }),
  requirePhoneForDelivery: () => undefined,
}));

import { createOrder, priceCart } from "./orders.js";

const items = (...ids: string[]) =>
  ids.map((fileId) => ({ variantId: "v1", fileId, quantity: 1 }));

const order = (...ids: string[]) =>
  createOrder({
    tenantId: "t1",
    galleryId: "g1",
    items: items(...ids),
    shippingMethodId: "s1",
    guestEmail: "e@example.com",
    shippingAddress: null,
    paymentMode: "offline_invoice",
  } as unknown as Parameters<typeof createOrder>[0]);

/** The code the frontend translates. */
const UNAVAILABLE = { name: "CheckoutValidationError", code: "photo_unavailable" };

beforeEach(() => {
  h.files = [
    { id: "f1", status: "ready", publicVisibility: "visible" },
    { id: "f2", status: "ready", publicVisibility: "visible" },
  ];
  h.beforeTransaction = null;
  h.lockSql = "";
  h.create.mockReset();
});

describe("ordering a photo", () => {
  it("locks the photos and creates the order in the same transaction", async () => {
    await order("f1", "f2", "f1");
    // Not FOR SHARE: that also blocks harmless updates (reorder, hide) and
    // deadlocks with them.
    expect(h.lockSql).toMatch(/ORDER BY "id"\s+FOR KEY SHARE/);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.create.mock.calls[0][0].inTransaction).toBe(true);
  });

  it.each([
    ["hidden by the studio", { status: "hidden" }],
    ["still processing", { status: "processing" }],
    ["waiting for approval", { publicVisibility: "hidden" }],
    ["rejected", { publicVisibility: "rejected" }],
  ])("refuses a photo that is %s, in the price preview and at checkout", async (_n, change) => {
    Object.assign(h.files[1], change);
    await expect(
      priceCart({
        tenantId: "t1",
        galleryId: "g1",
        items: items("f1", "f2"),
        shippingMethodId: null,
      })
    ).rejects.toMatchObject(UNAVAILABLE);
    await expect(order("f1", "f2")).rejects.toMatchObject(UNAVAILABLE);
    expect(h.create).not.toHaveBeenCalled();
  });

  it.each([
    ["hidden", () => (h.files[1].status = "hidden")],
    ["rejected", () => (h.files[1].publicVisibility = "rejected")],
    ["deleted", () => h.files.pop()],
  ])("creates no order when a photo is %s after pricing", async (_n, change) => {
    h.beforeTransaction = change;
    await expect(order("f1", "f2")).rejects.toMatchObject(UNAVAILABLE);
    expect(h.create).not.toHaveBeenCalled();
  });
});
