import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CheckoutValidationError } from "../services/print/customer-data.js";

import {
  hashConfirmationToken,
  newConfirmationToken,
} from "../services/print/confirmation-token.js";

/**
 * The order confirmation is readable only with the per-order token that the
 * checkout hands to the buyer. Knowing (or guessing) the short order number
 * is not enough, and every failure looks like an unknown order (#134).
 */

const resolveGalleryBySlug = vi.hoisted(() => vi.fn());
const isFeatureEnabled = vi.hoisted(() => vi.fn());
const loadVisitor = vi.hoisted(() => vi.fn());
const printOrderFindFirst = vi.hoisted(() => vi.fn());
const printOrderFindUnique = vi.hoisted(() => vi.fn());
const redisFails = vi.hoisted(() => ({ on: false }));
const createOrder = vi.hoisted(() => vi.fn());
const priceCart = vi.hoisted(() => vi.fn());
const createPaymentIntentForOrder = vi.hoisted(() => vi.fn());

vi.mock("../services/outbound-mail-gate.js", () => ({
  canSendExternalMail: vi.fn().mockResolvedValue(true),
}));
vi.mock("../db.js", () => ({
  prisma: {
    tenantPrintShopConfig: {
      findUnique: vi.fn().mockResolvedValue({ enabled: true }),
    },
    tenantStripeConnect: {
      findUnique: vi.fn().mockResolvedValue({ chargesEnabled: true }),
    },
    printOrder: { findFirst: printOrderFindFirst, findUnique: printOrderFindUnique },
  },
}));
vi.mock("../services/gallery-lookup.js", () => ({ resolveGalleryBySlug }));
vi.mock("../services/feature-flags.js", () => ({ isFeatureEnabled }));
vi.mock("./galleries.js", () => ({ loadVisitor }));
vi.mock("../services/print/orders.js", () => ({
  createOrder,
  priceCart,
}));
vi.mock("../services/print/payment.js", () => ({ createPaymentIntentForOrder }));
const onlineConfigured = vi.hoisted(() => ({ value: true }));
vi.mock("../services/stripe-client.js", () => ({
  isOnlinePrintPaymentConfigured: () => onlineConfigured.value,
}));
vi.mock("../services/print/providers.js", () => ({
  getPrintProvider: () => ({ label: "Self print" }),
}));
vi.mock("../services/print/shop.js", () => ({
  getInvoiceSettings: vi.fn(),
  resolveDefaultCountry: vi.fn(),
}));
vi.mock("../services/print/checkout-limits.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/print/checkout-limits.js")>()),
  reserveCheckout: vi.fn().mockResolvedValue(true),
}));

// In-memory stand-in for the Redis counters behind the e-mail check. Each
// eval() runs to completion before the next one starts, like a Lua script
// in Redis, so concurrent requests see atomic counters.
const redisStore = vi.hoisted(() => new Map<string, number>());
vi.mock("../services/queue.js", () => ({
  queueRedis: () => ({
    eval: async (script: string, numKeys: number, ...args: string[]) => {
      if (redisFails.on) throw new Error("redis down");
      const keys = args.slice(0, numKeys);
      if (script.includes("DECR")) {
        for (const k of keys) {
          if (redisStore.has(k)) redisStore.set(k, redisStore.get(k)! - 1);
        }
        return 1;
      }
      return keys.map((k) => {
        const n = (redisStore.get(k) ?? 0) + 1;
        redisStore.set(k, n);
        return n;
      });
    },
  }),
}));

// Real comparisons, wrapped so the tests can see that they ran.
const tokenCompare = vi.hoisted(() => ({ spy: null as null | ReturnType<typeof vi.fn> }));
vi.mock("../services/print/confirmation-token.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../services/print/confirmation-token.js")>();
  tokenCompare.spy = vi.fn(real.confirmationTokenMatches);
  return { ...real, confirmationTokenMatches: tokenCompare.spy };
});
const emailCompare = vi.hoisted(() => ({ spy: null as null | ReturnType<typeof vi.fn> }));
vi.mock("../services/print/order-email-check.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../services/print/order-email-check.js")>();
  emailCompare.spy = vi.fn(real.emailMatches);
  return { ...real, emailMatches: emailCompare.spy };
});

import {
  ORDER_EMAIL_LOOKUP_RATE_LIMIT,
  registerPrintShopPublicRoutes,
} from "./print-shop-public.js";
import { ORDER_EMAIL_CHECK_LIMITS } from "../services/print/order-email-check.js";

const GALLERIES: Record<string, { id: string; tenantId: string }> = {
  demo: { id: "gal-1", tenantId: "t1" },
  other: { id: "gal-2", tenantId: "t1" },
};

const tokenA = newConfirmationToken();
const tokenB = newConfirmationToken();

function order(orderNumber: string, galleryId: string, hash: string | null) {
  return {
    id: `id-${orderNumber}`,
    orderNumber,
    galleryId,
    confirmationTokenHash: hash,
    guestName: "Erika Mustermann",
    status: "paid",
    paymentMode: "stripe_connect",
    currency: "EUR",
    subtotalCents: 1000,
    shippingCents: 500,
    taxCents: 240,
    totalCents: 1500,
    events: [],
    items: [],
    shippingMethod: { name: "DHL" },
    trackingNumber: "TRACK-1",
    trackingCarrier: "DHL",
    trackingUrl: "https://tracking.example/1",
    guestEmail: "erika@example.com",
    providerKey: "manual_self_print",
    paidAt: null,
    shippedAt: null,
    deliveredAt: null,
  };
}

const ORDERS = [
  order("LP-20261221-AAAA", "gal-1", tokenA.hash),
  order("LP-20261221-BBBB", "gal-1", tokenB.hash),
  order("LP-20261221-CCCC", "gal-2", hashConfirmationToken("token-of-c")),
  // An order from before the token existed would have a backfilled hash
  // nobody knows; a null hash must not open the order either.
  order("LP-20261221-DDDD", "gal-1", null),
];

async function buildApp() {
  const app = Fastify();
  // Same global settings as server.ts, so per-route limits apply.
  await app.register(rateLimit, {
    max: 300,
    timeWindow: "1 minute",
    skipOnError: true,
  });
  await registerPrintShopPublicRoutes(app);
  await app.ready();
  return app;
}

beforeEach(() => {
  resolveGalleryBySlug.mockReset().mockImplementation(async (_req, slug: string) => {
    const g = GALLERIES[slug];
    if (!g) return null;
    return {
      id: g.id,
      title: "Gallery",
      tenantId: g.tenantId,
      status: "live",
      expiresAt: null,
      printShopEnabled: true,
    };
  });
  isFeatureEnabled.mockReset().mockResolvedValue(true);
  loadVisitor.mockReset().mockResolvedValue({ galleryId: "gal-1", accessId: "a1" });
  // The first lookup may only read what the comparison needs.
  printOrderFindFirst.mockReset().mockImplementation(
    async ({
      where,
      select,
    }: {
      where: { orderNumber: string; galleryId: string };
      select: Record<string, boolean>;
    }) => {
      const o = ORDERS.find(
        (x) => x.orderNumber === where.orderNumber && x.galleryId === where.galleryId
      );
      if (!o) return null;
      return Object.fromEntries(
        Object.keys(select).map((k) => [k, (o as Record<string, unknown>)[k]])
      );
    }
  );
  printOrderFindUnique.mockReset().mockImplementation(
    async ({ where }: { where: { id: string } }) =>
      ORDERS.find((o) => o.id === where.id) ?? null
  );
  tokenCompare.spy!.mockClear();
  emailCompare.spy!.mockClear();
  redisFails.on = false;
  createOrder.mockReset();
  createPaymentIntentForOrder.mockReset();
  redisStore.clear();
});

async function getOrder(slug: string, orderNumber: string, token?: string) {
  const app = await buildApp();
  const q = token === undefined ? "" : `?token=${encodeURIComponent(token)}`;
  return app.inject({
    method: "GET",
    url: `/g/${slug}/print-shop/order/${orderNumber}${q}`,
  });
}

describe("GET /g/:slug/print-shop/order/:orderNumber", () => {
  it("returns the order with the matching token", async () => {
    const res = await getOrder("demo", "LP-20261221-AAAA", tokenA.token);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.orderNumber).toBe("LP-20261221-AAAA");
    expect(body.guestName).toBe("Erika Mustermann");
    expect(body.trackingNumber).toBe("TRACK-1");
    // The hash never leaves the server.
    expect(JSON.stringify(body)).not.toContain(tokenA.hash);
  });

  const unknown = async () => getOrder("demo", "LP-20261221-ZZZZ", tokenA.token);

  it("answers an unknown order number with 404", async () => {
    const res = await unknown();
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "not_found" });
  });

  it.each([
    ["without a token", "LP-20261221-AAAA", undefined],
    ["with an empty token", "LP-20261221-AAAA", ""],
    ["with a wrong token", "LP-20261221-AAAA", "x".repeat(43)],
    ["with the token of another order", "LP-20261221-AAAA", tokenB.token],
    ["with the stored hash as token", "LP-20261221-AAAA", tokenA.hash],
    ["for an order without a stored token", "LP-20261221-DDDD", tokenA.token],
  ])("answers exactly like an unknown order %s", async (_label, num, token) => {
    const ref = await unknown();
    const res = await getOrder("demo", num, token);
    expect(res.statusCode).toBe(ref.statusCode);
    expect(res.body).toBe(ref.body);
  });

  it("does not show an order of another gallery, even with its token", async () => {
    const ref = await unknown();
    const res = await getOrder("demo", "LP-20261221-CCCC", "token-of-c");
    expect(res.statusCode).toBe(404);
    expect(res.body).toBe(ref.body);
    // and the lookup is scoped to the gallery of the slug
    expect(printOrderFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ galleryId: "gal-1" }),
      })
    );
  });

  it("loads no order details for a wrong token", async () => {
    await getOrder("demo", "LP-20261221-AAAA", tokenB.token);
    expect(printOrderFindUnique).not.toHaveBeenCalled();
    const select = printOrderFindFirst.mock.calls[0][0].select;
    expect(Object.keys(select).sort()).toEqual(["confirmationTokenHash", "id"]);
  });

  it("runs the token comparison for an unknown order number too", async () => {
    await getOrder("demo", "LP-20261221-ZZZZ", tokenA.token);
    expect(tokenCompare.spy).toHaveBeenCalledTimes(1);
    expect(printOrderFindUnique).not.toHaveBeenCalled();
  });

  it("shows the other gallery's order through that gallery with its token", async () => {
    const res = await getOrder("other", "LP-20261221-CCCC", "token-of-c");
    expect(res.statusCode).toBe(200);
  });
});

describe("POST /g/:slug/print-shop/checkout", () => {
  const body = {
    items: [
      {
        variantId: "11111111-1111-4111-8111-111111111111",
        fileId: "22222222-2222-4222-8222-222222222222",
        quantity: 1,
      },
    ],
    shippingMethodId: "33333333-3333-4333-8333-333333333333",
    guestFirstName: "Erika",
    guestLastName: "Mustermann",
    guestEmail: "erika@example.com",
    customerAddress: {
      street: "Street 1",
      postalCode: "12345",
      city: "Town",
      countryCode: "DE",
    },
    acceptedTerms: true,
  };

  beforeEach(() => {
    createOrder.mockResolvedValue({
      orderId: "o1",
      orderNumber: "LP-20261221-AAAA",
      confirmationToken: tokenA.token,
      totals: { totalCents: 1500 },
    });
    createPaymentIntentForOrder.mockResolvedValue({
      clientSecret: "cs",
      paymentIntentId: "pi",
    });
  });

  it.each(["offline_invoice", "stripe_connect"])(
    "hands the confirmation token to the buyer (%s)",
    async (paymentMode) => {
      const app = await buildApp();
      const res = await app.inject({
        method: "POST",
        url: "/g/demo/print-shop/checkout",
        payload: { ...body, paymentMode },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().confirmationToken).toBe(tokenA.token);
    }
  );

  it.each([
    ["checkout", createOrder, { ...body, paymentMode: "offline_invoice" }],
    ["price", priceCart, { items: body.items, shippingMethodId: null }],
  ])("%s names a photo that is no longer available by its code", async (path, fn, payload) => {
    fn.mockRejectedValueOnce(
      new CheckoutValidationError("photo_unavailable", "A photo is no longer available.")
    );
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: `/g/demo/print-shop/${path}`,
      payload,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("photo_unavailable");
  });

  it("takes no online order the operator has not set up payments for", async () => {
    onlineConfigured.value = false;
    try {
      createOrder.mockClear();
      const app = await buildApp();
      const res = await app.inject({
        method: "POST",
        url: "/g/demo/print-shop/checkout",
        payload: { ...body, paymentMode: "stripe_connect" },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe("online_payment_unavailable");
      expect(createOrder).not.toHaveBeenCalled();
    } finally {
      onlineConfigured.value = true;
    }
  });
});

describe("POST /g/:slug/print-shop/order/:orderNumber/lookup (e-mail check)", () => {
  async function lookup(
    app: Awaited<ReturnType<typeof buildApp>>,
    slug: string,
    orderNumber: string,
    email: unknown,
    ip = "203.0.113.1"
  ) {
    return app.inject({
      method: "POST",
      url: `/g/${slug}/print-shop/order/${orderNumber}/lookup`,
      payload: { email },
      remoteAddress: ip,
    });
  }

  it("returns the order for the buyer's e-mail", async () => {
    const app = await buildApp();
    const res = await lookup(app, "demo", "LP-20261221-AAAA", "erika@example.com");
    expect(res.statusCode).toBe(200);
    expect(res.json().orderNumber).toBe("LP-20261221-AAAA");
    expect(res.json().guestName).toBe("Erika Mustermann");
    // No token and no e-mail in the answer: the page keeps the data in memory.
    expect(res.json().confirmationToken).toBeUndefined();
    expect(res.body).not.toContain("erika@example.com");
  });

  it.each(["  Erika@Example.COM ", "ERIKA@EXAMPLE.COM", "erika@example.com\t"])(
    "accepts case and whitespace variants (%j)",
    async (email) => {
      const app = await buildApp();
      const res = await lookup(app, "demo", "LP-20261221-AAAA", email);
      expect(res.statusCode).toBe(200);
    }
  );

  it.each([
    ["a wrong e-mail", "demo", "LP-20261221-AAAA", "mallory@example.com"],
    ["an unknown order number", "demo", "LP-20261221-ZZZZ", "erika@example.com"],
    ["an order of another gallery", "demo", "LP-20261221-CCCC", "erika@example.com"],
    ["an empty e-mail", "demo", "LP-20261221-AAAA", ""],
    ["a missing e-mail", "demo", "LP-20261221-AAAA", undefined],
  ])("answers %s with the same 404", async (_label, slug, num, email) => {
    const app = await buildApp();
    const ref = await lookup(app, "demo", "LP-20261221-ZZZZ", "nobody@example.com", "198.51.100.9");
    const res = await lookup(app, slug, num, email);
    expect(ref.statusCode).toBe(404);
    expect(res.statusCode).toBe(404);
    expect(res.body).toBe(ref.body);
  });

  it("does not take the e-mail from the URL", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/g/demo/print-shop/order/LP-20261221-AAAA/lookup?email=erika%40example.com",
      payload: {},
    });
    expect(res.statusCode).toBe(404);
  });

  it("locks an order number after too many wrong e-mails, from any IP", async () => {
    const app = await buildApp();
    for (let i = 0; i < ORDER_EMAIL_CHECK_LIMITS.perOrder; i++) {
      const r = await lookup(app, "demo", "LP-20261221-AAAA", `guess${i}@example.com`, `192.0.2.${i}`);
      expect(r.statusCode).toBe(404);
    }
    // Now even the right e-mail from a fresh IP gets the same 404.
    const ref = await lookup(app, "demo", "LP-20261221-ZZZZ", "x@example.com", "198.51.100.200");
    const res = await lookup(app, "demo", "LP-20261221-AAAA", "erika@example.com", "198.51.100.201");
    expect(res.statusCode).toBe(404);
    expect(res.body).toBe(ref.body);
    // Another order of the gallery is not affected.
    const other = await lookup(app, "demo", "LP-20261221-BBBB", "erika@example.com", "198.51.100.202");
    expect(other.statusCode).toBe(200);
  });

  it("locks the whole gallery after too many wrong attempts across order numbers", async () => {
    const app = await buildApp();
    for (let i = 0; i < ORDER_EMAIL_CHECK_LIMITS.perGallery; i++) {
      const num = `LP-20261221-${i.toString(16).toUpperCase().padStart(4, "0")}`;
      await lookup(app, "demo", num, "erika@example.com", `10.0.${Math.floor(i / 250)}.${i % 250}`);
    }
    const res = await lookup(app, "demo", "LP-20261221-BBBB", "erika@example.com", "198.51.100.77");
    expect(res.statusCode).toBe(404);
    // A different gallery keeps working.
    const other = await lookup(app, "other", "LP-20261221-CCCC", "erika@example.com", "198.51.100.78");
    expect(other.statusCode).toBe(200);
  });

  it("has a strict per-IP rate limit", async () => {
    const app = await buildApp();
    const statuses: number[] = [];
    for (let i = 0; i <= ORDER_EMAIL_LOOKUP_RATE_LIMIT.max; i++) {
      statuses.push((await lookup(app, "demo", "LP-20261221-ZZZZ", "a@example.com")).statusCode);
    }
    expect(statuses.slice(0, ORDER_EMAIL_LOOKUP_RATE_LIMIT.max)).not.toContain(429);
    expect(statuses.at(-1)).toBe(429);
    expect(ORDER_EMAIL_LOOKUP_RATE_LIMIT.max).toBeLessThanOrEqual(10);
  });

  it("compares at most the cap when many lookups run at once", async () => {
    const app = await buildApp();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        lookup(app, "demo", "LP-20261221-AAAA", `guess${i}@example.com`, `192.0.2.${i}`)
      )
    );
    expect(results.every((r) => r.statusCode === 404)).toBe(true);
    expect(printOrderFindFirst.mock.calls.length).toBeLessThanOrEqual(
      ORDER_EMAIL_CHECK_LIMITS.perOrder
    );
    expect(emailCompare.spy!.mock.calls.length).toBeLessThanOrEqual(
      ORDER_EMAIL_CHECK_LIMITS.perOrder
    );
  });

  it("loads no order details for a wrong e-mail", async () => {
    const app = await buildApp();
    await lookup(app, "demo", "LP-20261221-AAAA", "mallory@example.com");
    expect(printOrderFindUnique).not.toHaveBeenCalled();
    const select = printOrderFindFirst.mock.calls[0][0].select;
    expect(Object.keys(select).sort()).toEqual(["guestEmail", "id"]);
  });

  it("runs the e-mail comparison for an unknown order number too", async () => {
    const app = await buildApp();
    await lookup(app, "demo", "LP-20261221-ZZZZ", "erika@example.com");
    expect(emailCompare.spy).toHaveBeenCalledTimes(1);
    expect(printOrderFindUnique).not.toHaveBeenCalled();
  });

  it("refuses, without comparing, when the counters are unavailable", async () => {
    redisFails.on = true;
    const app = await buildApp();
    const ref = await lookup(app, "demo", "LP-20261221-ZZZZ", "x@example.com");
    const res = await lookup(app, "demo", "LP-20261221-AAAA", "erika@example.com");
    expect(res.statusCode).toBe(404);
    expect(res.body).toBe(ref.body);
    expect(printOrderFindFirst).not.toHaveBeenCalled();
  });

  it("does not use up attempts with successful checks", async () => {
    const app = await buildApp();
    for (let i = 0; i < ORDER_EMAIL_CHECK_LIMITS.perOrder + 1; i++) {
      const r = await lookup(app, "demo", "LP-20261221-AAAA", "erika@example.com", `192.0.2.${i}`);
      expect(r.statusCode).toBe(200);
    }
  });
});
