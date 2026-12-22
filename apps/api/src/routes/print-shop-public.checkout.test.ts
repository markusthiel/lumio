import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Checkout and price preview: what a visitor gets to see when something
 *  goes wrong, and how often they may order. */

const createOrder = vi.hoisted(() => vi.fn());
const priceCart = vi.hoisted(() => vi.fn());
const createPaymentIntentForOrder = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    tenantPrintShopConfig: {
      findUnique: vi.fn().mockResolvedValue({ enabled: true }),
    },
    tenantStripeConnect: {
      findUnique: vi.fn().mockResolvedValue({ chargesEnabled: true }),
    },
  },
}));
vi.mock("../services/gallery-lookup.js", () => ({
  resolveGalleryBySlug: vi.fn(async (_req: unknown, slug: string) => ({
    id: `gal-${slug}`,
    title: "Gallery",
    tenantId: "t1",
    status: "live",
    expiresAt: null,
    printShopEnabled: true,
  })),
}));
vi.mock("../services/feature-flags.js", () => ({
  isFeatureEnabled: vi.fn().mockResolvedValue(true),
}));
vi.mock("./galleries.js", () => ({
  loadVisitor: vi.fn().mockResolvedValue({ galleryId: "gal-demo", accessId: "a1" }),
}));
vi.mock("../services/print/orders.js", () => ({ createOrder, priceCart }));
vi.mock("../services/print/payment.js", () => ({ createPaymentIntentForOrder }));
vi.mock("../services/stripe-client.js", () => ({
  isOnlinePrintPaymentConfigured: () => true,
}));
vi.mock("../services/print/providers.js", () => ({ getPrintProvider: vi.fn() }));
vi.mock("../services/print/shop.js", () => ({
  getInvoiceSettings: vi.fn(),
  resolveDefaultCountry: vi.fn(),
}));

const limits = vi.hoisted(() => ({
  reserveCheckout: vi.fn(),
  releaseCheckout: vi.fn(),
}));
vi.mock("../services/print/checkout-limits.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/print/checkout-limits.js")>()),
  ...limits,
}));

import { errorStatus } from "../lib/public-error.js";
import { CHECKOUT_LIMITS } from "../services/print/checkout-limits.js";
import { CartError } from "../services/print/order-error.js";
import { registerPrintShopPublicRoutes } from "./print-shop-public.js";

const V = "11111111-1111-4111-8111-111111111111";
const F = "22222222-2222-4222-8222-222222222222";
const S = "33333333-3333-4333-8333-333333333333";
const address = { street: "s", postalCode: "1", city: "c", countryCode: "DE" };
const items = [{ variantId: V, fileId: F, quantity: 1 }];
const checkoutBody = {
  items,
  shippingMethodId: S,
  guestFirstName: "Erika",
  guestLastName: "Mustermann",
  guestEmail: "erika@example.com",
  guestPhone: "+49 30 1234567",
  customerAddress: address,
  shippingAddress: address,
  paymentMode: "offline_invoice",
  acceptedTerms: true,
};
const INTERNAL = "Invalid `prisma.printOrder.create()` invocation: secret detail";

async function buildApp() {
  const app = Fastify();
  await app.register(rateLimit, { max: 300, timeWindow: "1 minute", skipOnError: true });
  // As in server.ts.
  app.setErrorHandler((err, _req, reply) => {
    const status = errorStatus(err);
    return reply.status(status).send({
      error: status >= 500 ? "internal_error" : err.name,
      message: status >= 500 ? "Internal server error" : err.message,
    });
  });
  await registerPrintShopPublicRoutes(app);
  await app.ready();
  return app;
}
type App = Awaited<ReturnType<typeof buildApp>>;

const checkout = (app: App, over: object = {}, slug = "demo", ip = "198.51.100.1") =>
  app.inject({
    method: "POST",
    url: `/g/${slug}/print-shop/checkout`,
    payload: { ...checkoutBody, ...over },
    remoteAddress: ip,
  });
const price = (app: App, over: object = {}) =>
  app.inject({
    method: "POST",
    url: "/g/demo/print-shop/price",
    payload: { items, shippingMethodId: S, ...over },
  });

beforeEach(() => {
  limits.reserveCheckout.mockReset().mockResolvedValue(true);
  limits.releaseCheckout.mockReset().mockResolvedValue(undefined);
  createOrder.mockReset().mockResolvedValue({
    orderId: "o1",
    orderNumber: "LP-1",
    confirmationToken: "tok",
    totals: {},
  });
  priceCart.mockReset().mockResolvedValue({ totalCents: 100 });
  createPaymentIntentForOrder
    .mockReset()
    .mockResolvedValue({ clientSecret: "cs", paymentIntentId: "pi" });
});

describe("error messages", () => {
  it("never repeats an unexpected error to the visitor", async () => {
    const app = await buildApp();
    createOrder.mockRejectedValue(new Error(INTERNAL));
    priceCart.mockRejectedValue(new Error(INTERNAL));
    for (const res of [await checkout(app), await price(app)]) {
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({
        error: "internal_error",
        message: "Internal server error",
      });
    }
  });

  it("does the same when the payment cannot be started", async () => {
    const app = await buildApp();
    for (const err of [
      new Error(INTERNAL),
      new Stripe.errors.StripePermissionError({
        type: "api_error",
        statusCode: 403,
        message: INTERNAL,
      } as never),
    ]) {
      createPaymentIntentForOrder.mockRejectedValue(err);
      const res = await checkout(app, { paymentMode: "stripe_connect" });
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toContain("secret");
    }
  });

  it("still says why a cart cannot be ordered", async () => {
    const app = await buildApp();
    createOrder.mockRejectedValue(new CartError("Versandmethode unbekannt"));
    priceCart.mockRejectedValue(new CartError("Versandmethode unbekannt"));
    const ordered = await checkout(app);
    expect(ordered.statusCode).toBe(400);
    expect(ordered.json()).toEqual({
      error: "checkout_failed",
      message: "Versandmethode unbekannt",
    });
    expect((await price(app)).json()).toEqual({
      error: "price_failed",
      message: "Versandmethode unbekannt",
    });
  });
});

describe("delivery country", () => {
  it("reaches the price preview and has its own error code in both answers", async () => {
    const app = await buildApp();
    await price(app, { shippingCountry: "us" });
    expect(priceCart).toHaveBeenCalledWith(
      expect.objectContaining({ shippingCountry: "US" })
    );
    const err = new CartError("x", "shipping_country_unsupported");
    priceCart.mockRejectedValue(err);
    createOrder.mockRejectedValue(err);
    for (const res of [await price(app), await checkout(app)]) {
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe("shipping_country_unsupported");
    }
  });
});

describe("checkout limits", () => {
  it("limits the checkouts per client address", async () => {
    const app = await buildApp();
    for (let i = 0; i < CHECKOUT_LIMITS.perIp; i++) {
      expect((await checkout(app)).statusCode).toBe(200);
    }
    const res = await checkout(app);
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toBe("too_many_orders");
    expect((await checkout(app, {}, "demo", "198.51.100.2")).statusCode).toBe(200);
    expect((await price(app)).statusCode).toBe(200);
  });

  // A refusal would let one visitor close the shop for everybody else.
  it("over a mail limit takes the order without a mail to the buyer", async () => {
    const app = await buildApp();
    await checkout(app);
    expect(limits.reserveCheckout).toHaveBeenCalledWith("gal-demo", "erika@example.com");
    expect(createOrder.mock.lastCall![0].withholdBuyerMail).toBe(false);
    limits.reserveCheckout.mockResolvedValue(false);
    expect((await checkout(app)).statusCode).toBe(200);
    expect(createOrder.mock.lastCall![0].withholdBuyerMail).toBe(true);
  });

  it("does not count online orders, which mail nobody before the payment", async () => {
    const app = await buildApp();
    expect((await checkout(app, { paymentMode: "stripe_connect" })).statusCode).toBe(200);
    expect(limits.reserveCheckout).not.toHaveBeenCalled();
  });

  it("does not count a checkout that placed no order", async () => {
    const app = await buildApp();
    createOrder.mockRejectedValueOnce(new CartError("x"));
    await checkout(app);
    expect(limits.releaseCheckout).toHaveBeenCalledWith("gal-demo", "erika@example.com");

    // Nor gives back what was never counted.
    limits.releaseCheckout.mockClear();
    limits.reserveCheckout.mockResolvedValueOnce(false);
    createOrder.mockRejectedValueOnce(new CartError("x"));
    await checkout(app);
    createOrder.mockRejectedValueOnce(new CartError("x"));
    await checkout(app, { paymentMode: "stripe_connect" });
    await checkout(app);
    expect(limits.releaseCheckout).not.toHaveBeenCalled();
  });
});
