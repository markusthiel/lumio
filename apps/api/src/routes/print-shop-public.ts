/**
 * Lumio API — Print-Shop Public-Routes (Endkunden)
 *
 * Routes die Endkunden aus der Galerie aufrufen koennen, ohne User-
 * Session. Authorization via Visitor-Cookie der Galerie (loadVisitor).
 *
 * Endpoints:
 *   GET  /g/:slug/print-shop/catalog      — Produkte + Versand + Settings
 *   POST /g/:slug/print-shop/price        — Preise berechnen (Vorschau)
 *   POST /g/:slug/print-shop/checkout     — Order anlegen + PaymentIntent
 *   GET  /g/:slug/print-shop/order/:n?token=  — order confirmation (token)
 *   POST /g/:slug/print-shop/order/:n/lookup  — same, by buyer e-mail
 *
 * Sichtbarkeit: alle Routes pruefen
 *   - Galerie existiert + live + nicht expired
 *   - Visitor-Cookie gueltig
 *   - Tenant hat Feature-Flag print_shop
 *   - TenantPrintShopConfig.enabled = true
 *   - Gallery.printShopEnabled !== false (null = uebernehmen)
 * Wenn irgendetwas davon FALSE: 404.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { prisma } from "../db.js";
import { config } from "../config.js";
import { rateLimitError } from "../lib/public-error.js";
import { isFeatureEnabled } from "../services/feature-flags.js";
import { resolveGalleryBySlug } from "../services/gallery-lookup.js";
import { loadVisitor } from "./galleries.js";
import { createOrder, priceCart } from "../services/print/orders.js";
import { CheckoutValidationError } from "../services/print/customer-data.js";
import { describeInvoiceSettings } from "../services/print/invoice-settings.js";
import {
  getInvoiceSettings,
  resolveDefaultCountry,
} from "../services/print/shop.js";
import { CartError, PrintOrderError } from "../services/print/order-error.js";
import { createPaymentIntentForOrder } from "../services/print/payment.js";
import { isOnlinePrintPaymentConfigured } from "../services/stripe-client.js";
import {
  CHECKOUT_LIMITS,
  releaseCheckout,
  reserveCheckout,
} from "../services/print/checkout-limits.js";
import { confirmationState } from "../services/print/confirmation-state.js";
import { getPrintProvider } from "../services/print/providers.js";
import {
  confirmationTokenMatches,
  NO_ORDER_TOKEN_HASH,
} from "../services/print/confirmation-token.js";
import {
  countEmailCheckAttempt,
  emailMatches,
  NO_ORDER_EMAIL,
  refundEmailCheckAttempt,
} from "../services/print/order-email-check.js";

/** Prueft Sichtbarkeit + liefert tenantId/galleryId zurueck. */
async function resolveGalleryForPrintShop(req: {
  tenantId: string;
  params: { slug: string };
}): Promise<{
  tenantId: string;
  galleryId: string;
  galleryTitle: string;
} | null> {
  const gallery = await resolveGalleryBySlug(req, req.params.slug, {
    select: {
      id: true,
      title: true,
      tenantId: true,
      status: true,
      expiresAt: true,
      printShopEnabled: true,
    },
  });
  if (!gallery || gallery.status !== "live") return null;
  if (gallery.expiresAt && gallery.expiresAt < new Date()) return null;
  if (gallery.printShopEnabled === false) return null;

  if (!(await isFeatureEnabled(gallery.tenantId, "print_shop"))) return null;
  const cfg = await prisma.tenantPrintShopConfig.findUnique({
    where: { tenantId: gallery.tenantId },
    select: { enabled: true },
  });
  if (!cfg?.enabled) return null;

  return {
    tenantId: gallery.tenantId,
    galleryId: gallery.id,
    galleryTitle: gallery.title,
  };
}

export async function registerPrintShopPublicRoutes(app: FastifyInstance) {
  // ----------------------------------------------------------------------
  // GET /g/:slug/print-shop/catalog
  // ----------------------------------------------------------------------
  // Liefert was Endkunden zum Browsen + Konfigurieren brauchen:
  //   - Print-Shop-Config (currency, vatHandling, terms/privacy URLs)
  //   - Stripe-Connect-Status (kann Endkunde online bezahlen?)
  //   - Liste aktiver Produkte mit Varianten
  //   - Liste aktiver Versandmethoden
  app.get<{ Params: { slug: string } }>(
    "/g/:slug/print-shop/catalog",
    async (req, reply) => {
      const gal = await resolveGalleryForPrintShop(req);
      if (!gal) return reply.status(404).send({ error: "not_found" });
      const visitor = await loadVisitor(
        req as Parameters<typeof loadVisitor>[0]
      );
      if (!visitor) return reply.status(401).send({ error: "unauthorized" });

      const [cfg, connect, products, shipping, invoiceSettings, defaultCountry] =
        await Promise.all([
        prisma.tenantPrintShopConfig.findUnique({
          where: { tenantId: gal.tenantId },
        }),
        prisma.tenantStripeConnect.findUnique({
          where: { tenantId: gal.tenantId },
        }),
        prisma.printProduct.findMany({
          where: { tenantId: gal.tenantId, enabled: true },
          orderBy: [{ displayOrder: "asc" }, { name: "asc" }],
          include: {
            variants: {
              where: { enabled: true },
              orderBy: [{ displayOrder: "asc" }, { widthMm: "asc" }],
              include: {
                // Price only, never cost — same deliberate split as the
                // response mapping below for the flat priceCents field.
                priceTiers: {
                  select: { minQty: true, maxQty: true, unitPriceCents: true },
                  orderBy: { minQty: "asc" },
                },
                // SKU stays internal (like providerVariantRef, also not
                // exposed here) — only what the picker needs to display.
                finishOptions: {
                  where: { enabled: true },
                  select: { id: true, name: true, priceDeltaCents: true },
                  orderBy: { displayOrder: "asc" },
                },
              },
            },
          },
        }),
        prisma.shippingMethod.findMany({
          where: { tenantId: gal.tenantId, enabled: true },
          orderBy: [{ displayOrder: "asc" }, { priceCents: "asc" }],
        }),
        getInvoiceSettings(gal.tenantId),
        resolveDefaultCountry(gal.tenantId),
      ]);

      // Pro Provider den Tenant-Eintrag prüfen — falls Provider in DB
      // disabled wurde, alle Produkte filtern.
      const tenantProviders = await prisma.tenantPrintProvider.findMany({
        where: { tenantId: gal.tenantId, enabled: true },
      });
      const enabledKeys = new Set(tenantProviders.map((p) => p.providerKey));
      // Self-Print ist implizit immer aktivierbar — wenn ein Produkt
      // self_print referenziert und kein Eintrag existiert, lassen wir
      // es durch sofern es Tenant-Produkte gibt.
      enabledKeys.add("manual_self_print");

      const filteredProducts = products
        .filter((p) => enabledKeys.has(p.providerKey))
        .map((p) => ({
          id: p.id,
          name: p.name,
          description: p.description,
          category: p.category,
          providerKey: p.providerKey,
          variants: p.variants.map((v) => ({
            id: v.id,
            name: v.name,
            widthMm: v.widthMm,
            heightMm: v.heightMm,
            aspectRatio: v.aspectRatio,
            finishType: v.finishType,
            priceCents: v.priceCents,
            priceTiers: v.priceTiers.map((t) => ({
              minQty: t.minQty,
              maxQty: t.maxQty,
              unitPriceCents: t.unitPriceCents,
            })),
            finishOptions: v.finishOptions.map((f) => ({
              id: f.id,
              name: f.name,
              priceDeltaCents: f.priceDeltaCents,
            })),
          })),
        }));

      const onlinePayment =
        isOnlinePrintPaymentConfigured() && !!connect?.chargesEnabled;
      return {
        gallery: { slug: req.params.slug, title: gal.galleryTitle },
        config: {
          studioDisplayName: cfg?.studioDisplayName ?? null,
          supportEmail: cfg?.supportEmail ?? null,
          vatHandling: cfg?.vatHandling ?? "inclusive",
          vatBps: cfg?.defaultVatBps ?? 1900,
          currency: cfg?.currency ?? "EUR",
          termsUrl: cfg?.termsUrl ?? null,
          privacyUrl: cfg?.privacyUrl ?? null,
        },
        payment: {
          stripeConnectReady: onlinePayment,
          offlineAvailable: true,
          stripePublishableKey: onlinePayment
            ? config.STRIPE_PUBLISHABLE_KEY ?? null
            : null,
          stripeAccountId: onlinePayment
            ? connect.stripeConnectedAccountId
            : null,
        },
        products: filteredProducts,
        // What the checkout asks for beyond name, address and phone: the
        // studio's own invoice settings. The server enforces the same rules
        // in createOrder().
        invoicing: describeInvoiceSettings(invoiceSettings),
        // The country the address fields start on (from the studio's legal
        // details), or null.
        defaultCountry,
        shipping: shipping.map((s) => ({
          id: s.id,
          name: s.name,
          priceCents: s.priceCents,
          estimatedDaysMin: s.estimatedDaysMin,
          estimatedDaysMax: s.estimatedDaysMax,
          countries: s.countries,
          isPickup: s.isPickup,
          freeShippingThresholdCents: s.freeShippingThresholdCents,
        })),
      };
    }
  );

  // ----------------------------------------------------------------------
  // POST /g/:slug/print-shop/price
  // ----------------------------------------------------------------------
  // Berechnet die Preise eines Carts zur Vorschau. Cart wird NICHT
  // persistiert.
  const priceSchema = z.object({
    items: z
      .array(
        z.object({
          variantId: z.string().uuid(),
          fileId: z.string().uuid(),
          // Deep quantity-break tiers (e.g. "400 and above") need a
          // generous ceiling — 99 was too low to ever reach them.
          quantity: z.number().int().min(1).max(999),
          crop: z
            .object({
              x: z.number().min(0).max(1),
              y: z.number().min(0).max(1),
              width: z.number().min(0).max(1),
              height: z.number().min(0).max(1),
            })
            .nullable()
            .optional(),
          // Required when the variant has finish options, rejected
          // otherwise — validated in priceCart()/resolveCartItemPricing(),
          // not here (depends on the variant's DB state).
          finishOptionId: z.string().uuid().nullable().optional(),
        })
      )
      .min(1),
    shippingMethodId: z.string().uuid().nullable(),
    shippingCountry: z.string().length(2).toUpperCase().nullish(),
  });
  app.post<{ Params: { slug: string } }>(
    "/g/:slug/print-shop/price",
    async (req, reply) => {
      const gal = await resolveGalleryForPrintShop(req);
      if (!gal) return reply.status(404).send({ error: "not_found" });
      const visitor = await loadVisitor(
        req as Parameters<typeof loadVisitor>[0]
      );
      if (!visitor) return reply.status(401).send({ error: "unauthorized" });
      const body = priceSchema.parse(req.body);
      try {
        const result = await priceCart({
          tenantId: gal.tenantId,
          galleryId: gal.galleryId,
          items: body.items.map((i) => ({
            variantId: i.variantId,
            fileId: i.fileId,
            quantity: i.quantity,
            crop: i.crop ?? null,
            finishOptionId: i.finishOptionId ?? null,
          })),
          shippingMethodId: body.shippingMethodId,
          shippingCountry: body.shippingCountry ?? null,
        });
        return result;
      } catch (err) {
        if (err instanceof CheckoutValidationError) {
          return reply.status(400).send({ error: err.code, message: err.message });
        }
        // Anything unexpected goes to the central error handler, which logs
        // it and answers without details.
        if (!(err instanceof CartError)) throw err;
        return reply.status(400).send({
          error: err.code ?? "price_failed",
          message: err.message,
        });
      }
    }
  );

  // ----------------------------------------------------------------------
  // POST /g/:slug/print-shop/checkout
  // ----------------------------------------------------------------------
  // Erstellt eine Order. Bei stripe_connect: zusaetzlich PaymentIntent
  // erzeugen und client_secret zurueckgeben.
  const addressSchema = z.object({
    street: z.string().trim().min(1).max(200),
    street2: z.string().trim().max(200).optional(),
    postalCode: z.string().trim().min(1).max(20),
    city: z.string().trim().min(1).max(100),
    region: z.string().trim().max(100).optional(),
    countryCode: z.string().length(2).toUpperCase(),
  });
  const checkoutSchema = z.object({
    items: priceSchema.shape.items,
    shippingMethodId: z.string().uuid(),
    // Customer registry (anagrafica). Name, email and the residence address
    // are always mandatory. Phone is required for a courier order and
    // optional for pickup, and the tax ID and the invoice identifiers are
    // asked for only as far as the studio's invoice settings say — all of
    // that is checked in createOrder(), which is where the shipping method
    // and the settings are known.
    guestFirstName: z.string().trim().min(1).max(100),
    guestLastName: z.string().trim().min(1).max(100),
    guestEmail: z.string().email().max(200),
    guestPhone: z.string().trim().max(50).nullish(),
    guestTaxCode: z.string().trim().max(40).nullish(),
    // Residence address — always collected, pickup orders included.
    customerAddress: addressSchema,
    // Required unless the chosen shipping method is a pickup method —
    // that depends on a DB lookup, so it's enforced in createOrder(),
    // not here.
    shippingAddress: addressSchema.optional(),
    // Present = the customer asked for an invoice; its address becomes the
    // order's billingAddress. Absent/null = no invoice.
    invoice: z
      .object({
        kind: z.enum(["private", "business"]),
        /** The company name, or first + last name for a private person. */
        name: z.string().trim().min(1).max(200),
        // Which of these are asked for or required is the studio's setting.
        vatNumber: z.string().trim().max(30).nullish(),
        taxCode: z.string().trim().max(40).nullish(),
        eAddress: z.string().trim().max(254).nullish(),
        address: addressSchema,
      })
      .nullable()
      .optional(),
    paymentMode: z.enum(["stripe_connect", "offline_invoice"]),
    guestNote: z.string().max(2000).optional(),
    /** AGB/Datenschutz-Zustimmung — Pflicht in DE */
    acceptedTerms: z.boolean(),
  });
  const checkoutRateLimit = {
    max: CHECKOUT_LIMITS.perIp,
    timeWindow: CHECKOUT_LIMITS.perIpWindow,
    errorResponseBuilder: rateLimitError(
      "too_many_orders",
      "Zu viele Bestellungen in kurzer Zeit. Bitte versuche es später noch einmal."
    ),
  };
  app.post<{ Params: { slug: string } }>(
    "/g/:slug/print-shop/checkout",
    { config: { rateLimit: checkoutRateLimit } },
    async (req, reply) => {
      const gal = await resolveGalleryForPrintShop(req);
      if (!gal) return reply.status(404).send({ error: "not_found" });
      const visitor = await loadVisitor(
        req as Parameters<typeof loadVisitor>[0]
      );
      if (!visitor) return reply.status(401).send({ error: "unauthorized" });
      const body = checkoutSchema.parse(req.body);

      if (!body.acceptedTerms) {
        return reply.status(400).send({
          error: "terms_required",
          message: "AGB-Zustimmung erforderlich.",
        });
      }

      // Stripe-Connect-Check fuer Online-Modus
      if (body.paymentMode === "stripe_connect") {
        const connect = await prisma.tenantStripeConnect.findUnique({
          where: { tenantId: gal.tenantId },
        });
        if (!isOnlinePrintPaymentConfigured() || !connect?.chargesEnabled) {
          return reply.status(400).send({
            error: "online_payment_unavailable",
            message: "Online-Bezahlung ist aktuell nicht verfügbar.",
          });
        }
      }

      // Only these orders write to the buyer before anything is paid.
      const mailsBuyerNow = body.paymentMode === "offline_invoice";
      let counted =
        mailsBuyerNow && (await reserveCheckout(gal.galleryId, body.guestEmail));
      const withholdBuyerMail = mailsBuyerNow && !counted;
      try {
        const created = await createOrder({
          tenantId: gal.tenantId,
          galleryId: gal.galleryId,
          items: body.items.map((i) => ({
            variantId: i.variantId,
            fileId: i.fileId,
            quantity: i.quantity,
            crop: i.crop ?? null,
            finishOptionId: i.finishOptionId ?? null,
          })),
          shippingMethodId: body.shippingMethodId,
          guestFirstName: body.guestFirstName,
          guestLastName: body.guestLastName,
          guestEmail: body.guestEmail,
          guestPhone: body.guestPhone ?? null,
          guestTaxCode: body.guestTaxCode ?? null,
          customerAddress: body.customerAddress,
          shippingAddress: body.shippingAddress ?? null,
          invoice: body.invoice ?? null,
          paymentMode: body.paymentMode,
          guestNote: body.guestNote ?? null,
          withholdBuyerMail,
        });
        counted = false; // used up: nothing to give back below
        if (withholdBuyerMail) {
          req.log.warn(
            { galleryId: gal.galleryId, orderId: created.orderId },
            "print.checkout_limit.buyer_mail_withheld"
          );
        }

        if (body.paymentMode === "stripe_connect") {
          const pi = await createPaymentIntentForOrder(created.orderId);
          return {
            orderId: created.orderId,
            orderNumber: created.orderNumber,
            // Only in this answer, to the visitor who placed the order.
            confirmationToken: created.confirmationToken,
            totals: created.totals,
            payment: {
              mode: "stripe_connect",
              clientSecret: pi.clientSecret,
              paymentIntentId: pi.paymentIntentId,
            },
          };
        }
        return {
          orderId: created.orderId,
          orderNumber: created.orderNumber,
          confirmationToken: created.confirmationToken,
          totals: created.totals,
          payment: { mode: "offline_invoice" },
        };
      } catch (err) {
        if (counted) await releaseCheckout(gal.galleryId, body.guestEmail);
        // A value that fails validation carries its own stable code and the
        // field concerned, so the frontend can translate it. A cart that
        // cannot be ordered stays checkout_failed with its reason. Anything
        // unexpected goes to the central error handler, which logs it and
        // answers without details.
        if (err instanceof CheckoutValidationError) {
          return reply.status(400).send({
            error: err.code,
            message: err.message,
            ...(err.field ? { field: err.field } : {}),
          });
        }
        if (err instanceof PrintOrderError) {
          return reply
            .status(409)
            .send({ error: err.code, message: err.message });
        }
        if (!(err instanceof CartError)) throw err;
        return reply.status(400).send({
          error: err.code ?? "checkout_failed",
          message: err.message,
        });
      }
    }
  );

  // ----------------------------------------------------------------------
  // GET /g/:slug/print-shop/order/:orderNumber?token=...
  // ----------------------------------------------------------------------
  // Confirmation page. The order number alone proves nothing (it is read out
  // on the phone, and older ones are guessable), so the order is shown only with the confirmation
  // token the checkout handed to the buyer (#134). Unknown number, order of
  // another gallery, missing or wrong token: all the same 404, so the
  // answer says nothing about which order numbers exist.
  app.get<{
    Params: { slug: string; orderNumber: string };
    Querystring: { token?: string };
  }>("/g/:slug/print-shop/order/:orderNumber", async (req, reply) => {
    const gal = await resolveGalleryForPrintShop(req);
    if (!gal) return reply.status(404).send({ error: "not_found" });
    const visitor = await loadVisitor(req as Parameters<typeof loadVisitor>[0]);
    if (!visitor) return reply.status(401).send({ error: "unauthorized" });

    // First only what the comparison needs, and the same comparison for an
    // unknown number (against a stand-in hash), so an existing and a
    // missing order cost the same. Details only after a match.
    const candidate = await prisma.printOrder.findFirst({
      where: { orderNumber: req.params.orderNumber, galleryId: gal.galleryId },
      select: { id: true, confirmationTokenHash: true },
    });
    const tokenOk = confirmationTokenMatches(
      req.query.token,
      candidate?.confirmationTokenHash ?? NO_ORDER_TOKEN_HASH
    );
    const order =
      tokenOk && candidate ? await loadConfirmationOrder(candidate.id) : null;
    if (!order) return reply.status(404).send({ error: "not_found" });
    return serializeConfirmationOrder(order);
  });

  // ----------------------------------------------------------------------
  // POST /g/:slug/print-shop/order/:orderNumber/lookup   { email }
  // ----------------------------------------------------------------------
  // Fallback for confirmation links without a token (all links from before
  // #134): the visitor proves the order is theirs with the e-mail address
  // it was placed with. The e-mail travels in the body only. Same 404 for
  // wrong e-mail, unknown number, other gallery and a locked counter.
  // The answer carries the order data only, no token: the page keeps it in
  // memory, and a reload asks again.
  const lookupSchema = z.object({ email: z.string().max(320) });
  app.post<{ Params: { slug: string; orderNumber: string } }>(
    "/g/:slug/print-shop/order/:orderNumber/lookup",
    { config: { rateLimit: ORDER_EMAIL_LOOKUP_RATE_LIMIT } },
    async (req, reply) => {
      const gal = await resolveGalleryForPrintShop(req);
      if (!gal) return reply.status(404).send({ error: "not_found" });
      const visitor = await loadVisitor(
        req as Parameters<typeof loadVisitor>[0]
      );
      if (!visitor) return reply.status(401).send({ error: "unauthorized" });

      const notFound = () => reply.status(404).send({ error: "not_found" });
      const parsed = lookupSchema.safeParse(req.body ?? {});
      const orderNumber = req.params.orderNumber;
      if (orderNumber.length > 40) return notFound();

      // Count first, atomically, and decide on the returned counts: no
      // comparison happens beyond the caps, however many requests run at
      // once. Without the counters there is no limit, so refuse.
      try {
        if (!(await countEmailCheckAttempt(gal.galleryId, orderNumber))) {
          return notFound();
        }
      } catch (err) {
        req.log.warn({ err }, "print.order_email_check.redis_failed");
        return notFound();
      }

      // Same shape as the GET route: compare first (against a stand-in for
      // an unknown number), load details only after a match.
      const candidate = await prisma.printOrder.findFirst({
        where: { orderNumber, galleryId: gal.galleryId },
        select: { id: true, guestEmail: true },
      });
      const emailOk = emailMatches(
        parsed.success ? parsed.data.email : "",
        candidate?.guestEmail ?? NO_ORDER_EMAIL
      );
      if (!emailOk || !candidate) return notFound();

      await refundEmailCheckAttempt(gal.galleryId, orderNumber).catch((err) =>
        req.log.warn({ err }, "print.order_email_check.redis_failed")
      );
      const order = await loadConfirmationOrder(candidate.id);
      if (!order) return notFound();
      return serializeConfirmationOrder(order);
    }
  );
}

/** Per-IP limit of the e-mail check; the per-order and per-gallery
 *  counters in order-email-check.ts come on top. */
export const ORDER_EMAIL_LOOKUP_RATE_LIMIT = {
  max: 10,
  timeWindow: "10 minutes",
} as const;

/** Full confirmation data; called only after the token or e-mail matched. */
async function loadConfirmationOrder(id: string) {
  return prisma.printOrder.findUnique({
    where: { id },
    include: {
      items: {
        include: {
          printProductVariant: {
            select: {
              name: true,
              widthMm: true,
              heightMm: true,
              printProduct: { select: { name: true, category: true } },
            },
          },
        },
      },
      shippingMethod: { select: { name: true } },
      events: {
        where: { eventType: { in: ["created", "payment_failed"] } },
        select: { eventType: true, data: true },
      },
    },
  });
}

/** What the confirmation page shows — no address, no e-mail, no token
 *  hash. */
async function serializeConfirmationOrder(
  order: NonNullable<Awaited<ReturnType<typeof loadConfirmationOrder>>>
) {
  const provider = getPrintProvider(order.providerKey);
  return {
    orderNumber: order.orderNumber,
    guestName: order.guestName,
    status: order.status,
    paymentMode: order.paymentMode,
    currency: order.currency,
    totals: {
      subtotalCents: order.subtotalCents,
      shippingCents: order.shippingCents,
      taxCents: order.taxCents,
      totalCents: order.totalCents,
    },
    items: order.items.map((i) => ({
      quantity: i.quantity,
      variantName: i.printProductVariant.name,
      productName: i.printProductVariant.printProduct.name,
      widthMm: i.printProductVariant.widthMm,
      heightMm: i.printProductVariant.heightMm,
      finishName: i.finishOptionName,
      totalPriceCents: i.totalPriceCents,
    })),
    shippingMethod: order.shippingMethod?.name ?? null,
    trackingNumber: order.trackingNumber,
    trackingCarrier: order.trackingCarrier,
    trackingUrl: order.trackingUrl,
    providerLabel: provider?.label ?? order.providerKey,
    ...(await confirmationState(order)),
    paidAt: order.paidAt ? order.paidAt.toISOString() : null,
    shippedAt: order.shippedAt ? order.shippedAt.toISOString() : null,
    deliveredAt: order.deliveredAt ? order.deliveredAt.toISOString() : null,
  };
}
