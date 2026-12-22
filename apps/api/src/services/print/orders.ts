/**
 * Lumio API — Print-Order-Service
 *
 * Pricing, Order-Creation, State-Machine. Aufgerufen aus:
 *   - Public-Routes (Endkunden-Checkout)
 *   - Studio-Routes (Status-Updates vom Fotograf)
 *   - Webhook-Handler (payment_intent.succeeded → status='paid')
 */
import type { Prisma } from "@prisma/client";

import { galleryFilesWhere } from "../../lib/gallery-files.js";
import { prisma } from "../../db.js";
import { logger } from "../../logger.js";
import { sendMail, type MailMessage } from "../mail.js";
import { canSendExternalMail } from "../outbound-mail-gate.js";
import { mayMailNow } from "../mail-cooldown.js";
import { resolveUnitPriceForQuantity, type PriceTierInput } from "./pricing-tiers.js";
import {
  CheckoutValidationError,
  normalizeCheckoutCustomer,
  requirePhoneForDelivery,
  type CheckoutAddressInput,
  type CheckoutCustomerInput,
} from "./customer-data.js";
import { getInvoiceSettings } from "./shop.js";
import { newConfirmationToken } from "./confirmation-token.js";
import { CartError, PrintOrderError } from "./order-error.js";
import { AFTER_PAYMENT } from "./order-events.js";
import { claimOrderMail } from "./mail-marker.js";
import {
  tmplPrintOrderConfirmGuest,
  tmplPrintOrderPaidGuest,
  tmplPrintOrderNotifyStudio,
  tmplPrintOrderShippedGuest,
  tmplPrintOrderReadyForPickupGuest,
} from "../mail-print.js";
import { config } from "../../config.js";
import { enqueue, Queues } from "../queue.js";
import { studioNotifyEnabled } from "../notifications.js";
import { tenantMailBranding } from "../notifier.js";
import {
  instanceMailLocale,
  normalizeLocale,
  tenantMailLocale,
} from "../mail-i18n.js";

// Order-Number: LP-YYYYMMDD-XXXXXXXXXX, 10 random hex digits. Still short
// enough to read out on the phone. Orders from before have 4 digits; their
// numbers stay valid.
import { randomBytes } from "node:crypto";

/** Random bytes in an order number. The number is unique across all studios,
 *  so two bytes (65,536 a day) collided on busy days; five do not. */
const ORDER_NUMBER_RANDOM_BYTES = 5;
/** Attempts to store an order before a number collision is given up on. */
const ORDER_NUMBER_ATTEMPTS = 3;

function generateOrderNumber(): string {
  const now = new Date();
  const yyyymmdd = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}${String(now.getUTCDate()).padStart(2, "0")}`;
  const rand = randomBytes(ORDER_NUMBER_RANDOM_BYTES).toString("hex").toUpperCase();
  return `LP-${yyyymmdd}-${rand}`;
}

/** Runs `create` with a new order number, and again with another one when
 *  that number is already taken. */
async function withOrderNumber<T>(
  create: (orderNumber: string) => Promise<T>
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await create(generateOrderNumber());
    } catch (err) {
      if (attempt >= ORDER_NUMBER_ATTEMPTS || !isOrderNumberTaken(err)) throw err;
    }
  }
}

function isOrderNumberTaken(err: unknown): boolean {
  const e = err as { code?: unknown; meta?: { target?: unknown } } | null;
  return (
    e?.code === "P2002" &&
    Array.isArray(e.meta?.target) &&
    e.meta.target.includes("orderNumber")
  );
}

// =============================================================================
// Pricing
// =============================================================================
export interface CartItemInput {
  variantId: string;
  quantity: number;
  crop?: { x: number; y: number; width: number; height: number } | null;
  fileId: string;
  /** Required when the variant has enabled finish options, rejected
   *  when it has none. */
  finishOptionId?: string | null;
}

export interface PricingResult {
  subtotalCents: number;
  shippingCents: number;
  taxCents: number;
  totalCents: number;
  applicationFeeCents: number;
  currency: string;
  vatBps: number;
  vatHandling: "inclusive" | "exclusive";
  /** Snapshot of the chosen shipping method's isPickup flag. false when
   *  no shippingMethodId was given (price-preview without a choice yet). */
  isPickupDelivery: boolean;
  /** Pro-Item-Aufschluesselung fuer Reporting / Order-Storage */
  items: Array<{
    variantId: string;
    fileId: string;
    quantity: number;
    unitPriceCents: number;
    totalPriceCents: number;
    crop: CartItemInput["crop"] | null;
    finishOptionId: string | null;
    finishOptionName: string | null;
    finishOptionSku: string | null;
  }>;
}

/**
 * Shipping (or pickup) price for a cart, after the method's free-shipping
 * threshold. The threshold is compared against the goods subtotal — never
 * including shipping itself — and is inclusive: a subtotal exactly on the
 * threshold already ships free. null threshold = never waived.
 *
 * Pure and DB-free on purpose, same as resolveCartItemPricing(): priceCart()
 * only adds the Prisma lookup around it. The frontend mirrors this in
 * lib/print-pricing.ts for the per-method price shown in the picker.
 */
export function resolveShippingCents(
  priceCents: number,
  freeShippingThresholdCents: number | null,
  subtotalCents: number
): number {
  if (
    freeShippingThresholdCents != null &&
    subtotalCents >= freeShippingThresholdCents
  ) {
    return 0;
  }
  return priceCents;
}

/** Whether a shipping method delivers to a country. An empty list means all
 *  countries. Mirrored in the frontend's lib/print-delivery.ts. */
function servesCountry(countries: string[], country: string): boolean {
  return (
    countries.length === 0 ||
    countries.some((c) => c.toUpperCase() === country.toUpperCase())
  );
}

export interface VariantFinishOptionInfo {
  id: string;
  name: string;
  sku: string | null;
  priceDeltaCents: number;
}

export interface VariantPricingInfo {
  priceCents: number;
  priceTiers: PriceTierInput[];
  finishOptions: VariantFinishOptionInfo[];
}

/**
 * Resolves the per-unit and line-total price for every cart line.
 *
 * Quantity-break tiers apply per FORMAT, not per photo: a customer
 * ordering 15 different photos as one "10x15" print each has 15 units
 * of that variant, not 15 separate lines that each individually only
 * "see" a quantity of 1. So the tier lookup uses the quantity SUMMED
 * across every cart line sharing the same variantId — each line's own
 * `quantity` still only determines that line's own total.
 *
 * Pure and DB-free on purpose: priceCart() is just this plus the
 * Prisma I/O (loading variants, verifying ownership) around it, kept
 * separate so the pricing math itself is directly unit-testable.
 */
export function resolveCartItemPricing(
  items: CartItemInput[],
  variantInfo: Map<string, VariantPricingInfo>
): PricingResult["items"] {
  const quantityByVariant = new Map<string, number>();
  for (const i of items) {
    quantityByVariant.set(
      i.variantId,
      (quantityByVariant.get(i.variantId) ?? 0) + i.quantity
    );
  }

  return items.map((i) => {
    const v = variantInfo.get(i.variantId)!;
    const totalQtyForVariant = quantityByVariant.get(i.variantId)!;
    const tierUnit = resolveUnitPriceForQuantity(v.priceCents, v.priceTiers, totalQtyForVariant);

    // Finish is required exactly when the variant offers any — no
    // silent default, since a surcharge could otherwise be skipped.
    let finishOption: VariantFinishOptionInfo | null = null;
    if (v.finishOptions.length > 0) {
      finishOption = v.finishOptions.find((f) => f.id === i.finishOptionId) ?? null;
      if (!finishOption) {
        throw new CartError(`Finish option required for variant ${i.variantId}`);
      }
    } else if (i.finishOptionId) {
      throw new CartError(`Variant ${i.variantId} has no finish options`);
    }
    const unit = tierUnit + (finishOption?.priceDeltaCents ?? 0);

    return {
      variantId: i.variantId,
      fileId: i.fileId,
      quantity: i.quantity,
      unitPriceCents: unit,
      totalPriceCents: unit * i.quantity,
      crop: i.crop ?? null,
      finishOptionId: finishOption?.id ?? null,
      finishOptionName: finishOption?.name ?? null,
      finishOptionSku: finishOption?.sku ?? null,
    };
  });
}

const photoUnavailable = () =>
  new CheckoutValidationError(
    "photo_unavailable",
    "A photo in the cart is no longer available in this gallery."
  );

/**
 * Locks the photos of a new order until its transaction ends and makes sure
 * they can still be ordered (ready and visible).
 *
 * Delete and reject remove the original. Both lock the row FOR UPDATE, so one
 * that runs at the same time either finishes first, then the photo is no
 * longer orderable and this throws, or it waits for the order, finds it and
 * refuses. So an order never loses its original.
 *
 * FOR KEY SHARE is the weakest lock that conflicts with those two. Orders of
 * the same photo do not wait for each other, and neither do updates that keep
 * the original (reorder, hide, processing); a stronger lock would deadlock
 * with updates of many rows. Sorted, like the lock in deleteFiles().
 */
async function lockOrderableFiles(
  tx: Prisma.TransactionClient,
  fileIds: string[]
): Promise<void> {
  const ids = [...new Set(fileIds)];
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "files"
    WHERE "id" = ANY(${ids}::uuid[])
      AND "status" = 'ready'
      AND "publicVisibility" = 'visible'
    ORDER BY "id"
    FOR KEY SHARE`;
  if (locked.length !== ids.length) throw photoUnavailable();
}

export async function priceCart(opts: {
  tenantId: string;
  galleryId: string;
  items: CartItemInput[];
  shippingMethodId: string | null;
  /** Country the prints are sent to. Null = not known yet (preview while the
   *  address is being typed); createOrder() always passes it. */
  shippingCountry?: string | null;
}): Promise<PricingResult> {
  if (opts.items.length === 0) {
    throw new CartError("Cart leer");
  }

  // Tenant-Config holen (VAT, Currency, Fee-Override)
  const cfg = await prisma.tenantPrintShopConfig.findUnique({
    where: { tenantId: opts.tenantId },
  });
  if (!cfg || !cfg.enabled) {
    throw new CartError("Print-Shop nicht aktiv");
  }

  // Plan-Fee-Default holen
  const sub = await prisma.billingSubscription.findFirst({
    where: { tenantId: opts.tenantId, status: { in: ["active", "trialing"] } },
    include: { plan: true },
    orderBy: { createdAt: "desc" },
  });
  const planFeeBps = sub?.plan?.printApplicationFeeBps ?? 0;
  const effectiveFeeBps = cfg.applicationFeeBpsOverride ?? planFeeBps;

  // Variants laden + Ownership verifizieren
  const variantIds = opts.items.map((i) => i.variantId);
  const variants = await prisma.printProductVariant.findMany({
    where: {
      id: { in: variantIds },
      enabled: true,
      printProduct: { tenantId: opts.tenantId, enabled: true },
    },
    include: {
      printProduct: { select: { vatBpsOverride: true } },
      priceTiers: { orderBy: { minQty: "asc" } },
      finishOptions: { where: { enabled: true }, orderBy: { displayOrder: "asc" } },
    },
  });
  const variantMap = new Map(variants.map((v) => [v.id, v]));
  if (variantMap.size !== new Set(variantIds).size) {
    throw new CartError("Eine Variante ist nicht (mehr) verfuegbar");
  }

  // Files verifizieren — muessen in der Galerie liegen + tenant-owned.
  // Only photos the visitor can see: ready and visible. createOrder() checks
  // this again under a lock, see lockOrderableFiles().
  const fileIds = opts.items.map((i) => i.fileId);
  const files = await prisma.file.findMany({
    where: {
      id: { in: fileIds },
      // auch Dateien, auf die eine Sammelgalerie verweist (#104)
      ...galleryFilesWhere(opts.galleryId),
      status: "ready",
      publicVisibility: "visible",
    },
    select: { id: true },
  });
  if (files.length !== new Set(fileIds).size) {
    throw photoUnavailable();
  }

  // Subtotal pro Item (Staffelpreis-Aufloesung: siehe resolveCartItemPricing)
  const pricedItems = resolveCartItemPricing(
    opts.items,
    new Map(
      variants.map((v) => [
        v.id,
        { priceCents: v.priceCents, priceTiers: v.priceTiers, finishOptions: v.finishOptions },
      ])
    )
  );
  const subtotalCents = pricedItems.reduce((s, i) => s + i.totalPriceCents, 0);

  // Shipping — after the subtotal, because the method's free-shipping
  // threshold is measured against it.
  let shippingCents = 0;
  let isPickupDelivery = false;
  if (opts.shippingMethodId) {
    const sm = await prisma.shippingMethod.findFirst({
      where: {
        id: opts.shippingMethodId,
        tenantId: opts.tenantId,
        enabled: true,
      },
    });
    if (!sm) throw new CartError("Versandmethode unbekannt");
    if (
      !sm.isPickup &&
      opts.shippingCountry &&
      !servesCountry(sm.countries, opts.shippingCountry)
    ) {
      throw new CartError(
        "Diese Versandart liefert nicht in das gewählte Land.",
        "shipping_country_unsupported"
      );
    }
    shippingCents = resolveShippingCents(
      sm.priceCents,
      sm.freeShippingThresholdCents,
      subtotalCents
    );
    isPickupDelivery = sm.isPickup;
  }

  // Tax: vereinfacht — gemeinsamer VAT-Bps (Mischsteuern muessten pro Variante
  // gerechnet werden; sparen wir uns aktuell, default genuegt)
  const vatBps = cfg.defaultVatBps;
  let taxCents: number;
  let totalCents: number;
  if (cfg.vatHandling === "inclusive") {
    // Preise sind Brutto; Steuer aus Brutto rausgerechnet
    const grossWithShipping = subtotalCents + shippingCents;
    taxCents = Math.round(
      (grossWithShipping * vatBps) / (10000 + vatBps)
    );
    totalCents = grossWithShipping;
  } else {
    // Preise sind Netto, Steuer kommt drauf
    taxCents = Math.round(((subtotalCents + shippingCents) * vatBps) / 10000);
    totalCents = subtotalCents + shippingCents + taxCents;
  }

  const applicationFeeCents = Math.round(
    (totalCents * effectiveFeeBps) / 10000
  );

  return {
    subtotalCents,
    shippingCents,
    taxCents,
    totalCents,
    applicationFeeCents,
    currency: cfg.currency,
    vatBps,
    vatHandling: cfg.vatHandling as "inclusive" | "exclusive",
    isPickupDelivery,
    items: pricedItems,
  };
}

// =============================================================================
// Order-Creation
// =============================================================================
export interface CheckoutInput extends CheckoutCustomerInput {
  tenantId: string;
  galleryId: string;
  items: CartItemInput[];
  shippingMethodId: string;
  guestEmail: string;
  /** Null only allowed when the resolved shipping method is a pickup
   *  method — enforced below, after priceCart() resolves it. */
  shippingAddress: CheckoutAddressInput | null;
  paymentMode: "stripe_connect" | "offline_invoice";
  guestNote?: string | null;
  /** Take the order without writing to the buyer before it is paid or
   *  accepted: too many such mails went out (checkout-limits.ts). */
  withholdBuyerMail?: boolean;
}

/** When the studio hears about a new order. An offline_invoice order is
 *  real from the start, so the studio is told at creation. An online
 *  (stripe_connect) order only counts once it is paid: telling the studio
 *  at creation would add a mail for every checkout abandoned at the
 *  Stripe step. Any other mode (cash_on_delivery is only set by the
 *  studio itself) gets no such mail. */
export function studioNewOrderMailTrigger(
  paymentMode: string
): "created" | "paid" | null {
  if (paymentMode === "offline_invoice") return "created";
  if (paymentMode === "stripe_connect") return "paid";
  return null;
}

/** Creates an order, always starting in 'pending_payment'. stripe_connect
 *  orders move to 'paid' once the payment succeeds; offline_invoice
 *  orders require a studio staff member to confirm payment manually via
 *  the 'mark_paid' transition (with a payment reference). */
export async function createOrder(input: CheckoutInput): Promise<{
  orderId: string;
  orderNumber: string;
  /** Plain confirmation token for the buyer's confirmation URL (#134).
   *  Only its hash is stored; hand it to nobody but the buyer. */
  confirmationToken: string;
  totals: PricingResult;
}> {
  // Customer data first, before pricing: what it has to contain follows the
  // studio's invoice settings, and a typo in a tax code should not cost a
  // pricing round trip.
  const customer = normalizeCheckoutCustomer(
    input,
    await getInvoiceSettings(input.tenantId)
  );

  const totals = await priceCart({
    tenantId: input.tenantId,
    galleryId: input.galleryId,
    items: input.items,
    shippingMethodId: input.shippingMethodId,
    shippingCountry: input.shippingAddress?.countryCode ?? null,
  });
  if (!totals.isPickupDelivery && !input.shippingAddress) {
    throw new CartError("Lieferadresse erforderlich fuer diese Versandmethode");
  }
  // A courier needs a phone number; pickup does not. Only known now, once
  // priceCart() has resolved the shipping method.
  requirePhoneForDelivery(customer.guestPhone, totals.isPickupDelivery);
  // The phone is collected once, with the customer's details — put it on
  // the shipping address too, since the lab adapters, the mails and the
  // studio's address block all read the phone from there.
  const shippingAddress =
    !totals.isPickupDelivery && input.shippingAddress
      ? {
          ...input.shippingAddress,
          ...(customer.guestPhone ? { phone: customer.guestPhone } : {}),
        }
      : null;

  // Provider-Resolve: erste Variante reicht — alle Items eines Carts
  // muessen denselben Provider haben (sonst splitten wir spaeter).
  const firstVariant = await prisma.printProductVariant.findUnique({
    where: { id: input.items[0].variantId },
    include: { printProduct: { select: { providerKey: true } } },
  });
  if (!firstVariant) throw new CartError("Variante nicht gefunden");
  const providerKey = firstVariant.printProduct.providerKey;

  const confirmation = newConfirmationToken();

  // Nobody has checked the address yet. For an online order the payment does
  // that in effect, so the buyer hears from us once it is through. The same
  // goes for other orders when the mail has to be withheld.
  const mailBuyerNow =
    input.paymentMode !== "stripe_connect" &&
    !input.withholdBuyerMail &&
    (await canSendExternalMail(input.tenantId));

  const insertOrder = (orderNumber: string) => prisma.$transaction(async (tx) => {
    await lockOrderableFiles(
      tx,
      totals.items.map((i) => i.fileId)
    );
    return tx.printOrder.create({
      data: {
        orderNumber,
        confirmationTokenHash: confirmation.hash,
        tenantId: input.tenantId,
        galleryId: input.galleryId,
        guestEmail: input.guestEmail.toLowerCase().trim(),
        guestName: customer.guestName,
        guestFirstName: customer.guestFirstName,
        guestLastName: customer.guestLastName,
        guestPhone: customer.guestPhone,
        guestTaxCode: customer.guestTaxCode,
        customerAddress: customer.customerAddress as never,
        shippingAddress: shippingAddress as never,
        billingAddress: customer.billingAddress as never,
        invoiceRequested: customer.invoiceRequested,
        invoiceKind: customer.invoiceKind,
        invoiceName: customer.invoiceName,
        invoiceVatNumber: customer.invoiceVatNumber,
        invoiceTaxCode: customer.invoiceTaxCode,
        invoiceEAddress: customer.invoiceEAddress,
        paymentMode: input.paymentMode,
        subtotalCents: totals.subtotalCents,
        shippingCents: totals.shippingCents,
        taxCents: totals.taxCents,
        totalCents: totals.totalCents,
        applicationFeeCents: totals.applicationFeeCents,
        currency: totals.currency,
        status: "pending_payment",
        providerKey,
        shippingMethodId: input.shippingMethodId,
        isPickupDelivery: totals.isPickupDelivery,
        guestNote: input.guestNote ?? null,
        items: {
          create: totals.items.map((i) => ({
            printProductVariantId: i.variantId,
            fileId: i.fileId,
            crop: (i.crop ?? null) as never,
            quantity: i.quantity,
            unitPriceCents: i.unitPriceCents,
            totalPriceCents: i.totalPriceCents,
            finishOptionId: i.finishOptionId,
            finishOptionName: i.finishOptionName,
            finishOptionSku: i.finishOptionSku,
          })),
        },
        events: {
          create: [
            {
              eventType: "created",
              actor: "guest",
              data: {
                paymentMode: input.paymentMode,
                ...(mailBuyerNow ? {} : { buyerMail: AFTER_PAYMENT }),
              } as never,
            },
            // Shown in the order timeline, and tells buyerMailIsDue() that the
            // buyer already has the order in writing.
            ...(mailBuyerNow
              ? [
                  {
                    eventType: "mails_sent_created",
                    actor: "system",
                    data: {} as never,
                  },
                ]
              : []),
          ],
        },
      },
    });
  });
  const { id: orderId, orderNumber } = await withOrderNumber(
    async (orderNumber) => ({ ...(await insertOrder(orderNumber)), orderNumber })
  );

  // Order received: tell the customer (and the studio, for an offline
  // invoice — see studioNewOrderMailTrigger). The order is still
  // 'pending_payment' here; the payment mail follows once it is paid.
  if (input.paymentMode !== "stripe_connect") {
    void (async () => {
      // Over a mail limit the studio gets one mail for several orders.
      if (
        input.withholdBuyerMail &&
        !(await mayMailNow("order", input.galleryId, orderId))
      ) {
        return;
      }
      await sendOrderMails(orderId, mailBuyerNow ? "created" : "created_studio");
    })().catch((err) =>
      logger.warn({ err, orderId }, "print.order.mail_failed")
    );
  }

  return {
    orderId,
    orderNumber,
    confirmationToken: confirmation.token,
    totals,
  };
}

// =============================================================================
// State-Transitions
// =============================================================================
type Transition =
  | {
      type: "mark_paid";
      actor: "system" | "studio";
      actorUserId?: string;
      paymentReference?: string;
    }
  // Studio-only: the studio lets the customer pay on delivery instead of
  // upfront. Moves the order to 'confirmed' (accepted, payment still due).
  | { type: "approve_cod"; actor: "studio"; actorUserId?: string }
  // Studio-only: records the money collected on delivery of a
  // cash_on_delivery order. Does not change the fulfilment status.
  | {
      type: "collect_payment";
      actor: "studio";
      actorUserId?: string;
      paymentMethod: string;
      paymentReference?: string;
    }
  | { type: "mark_in_production"; actor: "studio" | "system"; actorUserId?: string }
  | {
      type: "mark_shipped";
      actor: "studio" | "system";
      actorUserId?: string;
      trackingNumber?: string;
      trackingCarrier?: string;
      trackingUrl?: string;
    }
  | {
      type: "mark_ready_for_pickup";
      actor: "studio" | "system";
      actorUserId?: string;
    }
  | { type: "mark_delivered"; actor: "studio" | "system"; actorUserId?: string }
  | { type: "cancel"; actor: "studio" | "system" | "guest"; actorUserId?: string; reason?: string }
  | {
      type: "refund";
      actor: "studio" | "system";
      actorUserId?: string;
      reason?: string;
      /** The money was given back outside Lumio (e.g. in the Stripe
       *  dashboard or by bank transfer): record it, do not call Stripe. */
      external?: boolean;
    };

/**
 * Druckfertige Crop-Dateien fuer eine Bestellung rendern lassen (#55).
 *
 * Wird beim Uebergang nach `paid` angestossen — nicht schon bei
 * Erstellung, weil eine per Stripe abgebrochene Bestellung sonst Dateien
 * im Storage hinterliesse, die nie jemand braucht. Auch offline_invoice-
 * Orders starten jetzt in `pending_payment` und werden erst per
 * mark_paid-Transition (Zahlungsreferenz durchs Studio) zu `paid` — der
 * Render-Enqueue laeuft also fuer beide Payment-Modes ausschliesslich
 * hier.
 *
 * Fire-and-forget wie die Mails daneben: schlaegt der Enqueue fehl, geht
 * die Bestellung trotzdem durch — das Studio hat dann das Original plus
 * die Crop-Werte aus der Bestellansicht, wie vor Stufe 2.
 */
export function enqueuePrintRenders(orderId: string): void {
  void enqueue(Queues.FILE_PROCESSING, {
    type: "render_print_item",
    orderId,
  }).catch((err) =>
    logger.warn({ err, orderId }, "print.order.render_enqueue_failed")
  );
}

/** True when a 'mark_paid' transition on an offline_invoice order is
 *  missing the payment reference it requires. stripe_connect orders
 *  never require one — stripeChargeId already is their reference. */
export function isMissingRequiredPaymentReference(
  transitionType: Transition["type"],
  paymentMode: string,
  paymentReference: string | undefined
): boolean {
  return (
    transitionType === "mark_paid" &&
    paymentMode === "offline_invoice" &&
    !paymentReference?.trim()
  );
}

/** How a cash_on_delivery order was (or wasn't yet) paid. */
export const COLLECT_PAYMENT_METHODS = ["cash", "card_pos", "bank_transfer"] as const;

/** Allowed next transitions from a given status. The 'in_production'
 *  step forks on isPickupDelivery: courier orders move to 'shipped',
 *  pickup orders to 'ready_for_pickup' — both converge back on the
 *  shared 'delivered' terminal status.
 *
 *  'confirmed' is the studio-approved cash_on_delivery counterpart of
 *  'paid' (it gates production the same way). Payment on delivery is
 *  recorded with 'collect_payment', which leaves the status alone and is
 *  offered until the money is in; an order that was never paid cannot be
 *  refunded.
 *
 *  unrefundedCharge: an online payment is on record and was not given back.
 *  Such an order is refunded, not just cancelled, and stays refundable even
 *  when it is already closed (the payment arrived too late). */
export function allowedTransitionsFor(
  status: string,
  isPickupDelivery: boolean,
  payment?: { paymentMode: string; paid: boolean; unrefundedCharge?: boolean }
): Transition["type"][] {
  const base = ((): Transition["type"][] => {
    switch (status) {
      case "draft":
        return ["cancel"];
      case "pending_payment":
        return ["mark_paid", "approve_cod", "cancel"];
      case "confirmed":
        return ["mark_in_production", "cancel"];
      case "paid":
        return ["mark_in_production", "cancel", "refund"];
      case "in_production":
        return isPickupDelivery
          ? ["mark_ready_for_pickup", "cancel", "refund"]
          : ["mark_shipped", "cancel", "refund"];
      case "shipped":
      case "ready_for_pickup":
        return ["mark_delivered", "refund"];
      case "delivered":
        return ["refund"];
      default:
        return [];
    }
  })();
  if (payment?.unrefundedCharge) {
    return [...base.filter((t) => t !== "cancel" && t !== "refund"), "refund"];
  }
  if (payment?.paymentMode !== "cash_on_delivery" || payment.paid) return base;
  // Unpaid cash_on_delivery: nothing to refund yet, but the payment can
  // be collected at any point from confirmation on.
  const withoutRefund = base.filter((t) => t !== "refund");
  const collectable = [
    "confirmed",
    "in_production",
    "shipped",
    "ready_for_pickup",
    "delivered",
  ];
  return collectable.includes(status)
    ? [...withoutRefund, "collect_payment"]
    : withoutRefund;
}

export async function transitionOrder(
  orderId: string,
  t: Transition
): Promise<void> {
  const order = await prisma.printOrder.findUnique({
    where: { id: orderId },
  });
  if (!order) throw new Error("Order nicht gefunden");

  const allowedHere = allowedTransitionsFor(order.status, order.isPickupDelivery, {
    paymentMode: order.paymentMode,
    paid: order.paidAt !== null,
    unrefundedCharge: order.stripeChargeId !== null && order.refundMethod === null,
  });
  if (!allowedHere.includes(t.type)) {
    throw new Error(
      `Transition ${t.type} aus Status ${order.status} nicht erlaubt`
    );
  }
  if (
    isMissingRequiredPaymentReference(
      t.type,
      order.paymentMode,
      t.type === "mark_paid" ? t.paymentReference : undefined
    )
  ) {
    throw new Error(
      "paymentReference erforderlich, um eine offline_invoice-Bestellung als bezahlt zu markieren"
    );
  }

  if (
    t.type === "collect_payment" &&
    !(COLLECT_PAYMENT_METHODS as readonly string[]).includes(t.paymentMethod)
  ) {
    throw new Error("Zahlungsart ungueltig");
  }

  // These three close the order for online payment. Cancel the Stripe
  // PaymentIntent first and stop if that is not possible (e.g. the payment
  // just went through), so no payment can arrive for an order that is no
  // longer waiting for one. A payment that is out of reach for good does not
  // hold the order up; the reason goes into the timeline.
  let stripeUnreachable: string | null = null;
  if (
    (t.type === "approve_cod" || t.type === "cancel" || t.type === "mark_paid") &&
    order.paymentMode === "stripe_connect" &&
    order.stripePaymentIntentId
  ) {
    // Lazy import: no Stripe client on installations without Stripe.
    const { cancelPaymentIntentForOrder } = await import("./payment.js");
    stripeUnreachable = await cancelPaymentIntentForOrder(orderId);
  }

  const now = new Date();
  const updates: Record<string, unknown> = {};
  switch (t.type) {
    case "approve_cod":
      updates.status = "confirmed";
      updates.paymentMode = "cash_on_delivery";
      break;
    case "collect_payment":
      updates.paidAt = now;
      updates.paymentMethod = t.paymentMethod;
      if (t.paymentReference?.trim()) {
        updates.paymentReference = t.paymentReference.trim();
      }
      break;
    case "mark_paid":
      updates.status = "paid";
      updates.paidAt = now;
      if (t.paymentReference?.trim()) {
        updates.paymentReference = t.paymentReference.trim();
      }
      break;
    case "mark_in_production":
      updates.status = "in_production";
      updates.productionStartedAt = now;
      break;
    case "mark_shipped":
      updates.status = "shipped";
      updates.shippedAt = now;
      if (t.trackingNumber) updates.trackingNumber = t.trackingNumber;
      if (t.trackingCarrier) updates.trackingCarrier = t.trackingCarrier;
      if (t.trackingUrl) updates.trackingUrl = t.trackingUrl;
      break;
    case "mark_ready_for_pickup":
      updates.status = "ready_for_pickup";
      updates.readyForPickupAt = now;
      break;
    case "mark_delivered":
      updates.status = "delivered";
      updates.deliveredAt = now;
      break;
    case "cancel":
      updates.status = "cancelled";
      updates.cancelledAt = now;
      break;
    case "refund":
      updates.status = "refunded";
      updates.refundedAt = now;
      break;
  }

  // Online money goes back through Stripe first; the status follows only
  // when Stripe has confirmed it. An order paid any other way, or one the
  // studio says it refunded elsewhere, is only recorded.
  let refund: { refundId: string; chargeId: string } | null = null;
  if (t.type === "refund") {
    const paidOnline =
      order.paymentMode === "stripe_connect" || order.stripeChargeId !== null;
    if (paidOnline && !t.external) {
      const { refundStripeChargeForOrder } = await import("./payment.js");
      try {
        refund = await refundStripeChargeForOrder(orderId);
      } catch (err) {
        if (err instanceof PrintOrderError && err.code === "refund_failed") {
          await prisma.printOrderEvent.create({
            data: {
              printOrderId: orderId,
              eventType: "refund_failed",
              actor: t.actor,
              actorUserId: t.actorUserId ?? null,
              data: { stripeCode: err.stripeCode ?? null } as never,
            },
          });
        }
        if (err instanceof PrintOrderError && err.code === "refund_pending") {
          await recordPendingRefund(orderId, err.refundId, t);
        }
        throw err;
      }
      updates.stripeChargeId = refund.chargeId;
    }
    updates.refundMethod = refund ? "stripe" : "external";
  }

  // Only from the state that was read above: a payment (or a colleague) may
  // have moved the order on since, or the checkout may have opened a
  // PaymentIntent. A refund that Stripe has confirmed is a fact and is
  // written whatever the status is now, but only once.
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.printOrder.updateMany({
      where: refund
        ? { id: orderId, refundMethod: order.refundMethod }
        : {
            id: orderId,
            status: order.status,
            stripePaymentIntentId: order.stripePaymentIntentId,
            ...(t.type === "collect_payment" ? { paidAt: null } : {}),
          },
      data: updates,
    });
    if (count === 0) {
      throw new PrintOrderError(
        "order_changed",
        "Die Bestellung wurde inzwischen geaendert"
      );
    }
    await tx.printOrderEvent.create({
      data: {
        printOrderId: orderId,
        eventType: t.type,
        actor: t.actor,
        actorUserId: t.actorUserId ?? null,
        data: {
          ...(extractEventData(t, order.paymentMode) ?? {}),
          ...(refund ?? {}),
          ...(stripeUnreachable ? { stripeUnreachable } : {}),
        } as never,
      },
    });
  });

  // Mail-Trigger
  if (t.type === "approve_cod") {
    // Production-ready from here on, same as a paid order: render the
    // print files now (only reachable once, from 'pending_payment').
    enqueuePrintRenders(orderId);
    // The buyer may not have been written to yet. Now that the studio has
    // accepted the order, they are.
    await mailAcceptedOrderToBuyer(orderId, order.tenantId);
  } else if (t.type === "mark_paid" || t.type === "collect_payment") {
    // Marker VOR dem Mail-Versand setzen (nicht danach) — sonst findet
    // der print-mail-sweeper (laeuft alle 30s) dieselbe Order noch
    // ohne Marker und verschickt die 'paid'-Mail ein zweites Mal.
    // Nur wer den Marker tatsaechlich anlegt, verschickt auch: Doppelklick,
    // wiederholter Request und Sweeper sperren sich ueber die Bestellung.
    const markerCreated = await claimOrderMail(orderId, "mails_sent_paid", {
      trigger: `${t.type}_transition`,
    });
    if (markerCreated) {
      void sendOrderMails(orderId, "paid").catch((err) =>
        logger.warn({ err, orderId }, "print.order.mail_failed")
      );
      // Render files exist already for a cash_on_delivery order (rendered
      // when the studio approved it).
      if (t.type === "mark_paid") enqueuePrintRenders(orderId);
    }
  } else if (t.type === "mark_shipped") {
    void sendOrderMails(orderId, "shipped").catch((err) =>
      logger.warn({ err, orderId }, "print.order.mail_failed")
    );
  } else if (t.type === "mark_ready_for_pickup") {
    void sendOrderMails(orderId, "ready_for_pickup").catch((err) =>
      logger.warn({ err, orderId }, "print.order.mail_failed")
    );
  }
}

/** True while the buyer has not been sent the order yet. */
async function buyerMailIsDue(orderId: string): Promise<boolean> {
  const waiting = await prisma.printOrderEvent.findFirst({
    where: {
      printOrderId: orderId,
      eventType: "created",
      data: { path: ["buyerMail"], equals: AFTER_PAYMENT },
    },
    select: { id: true },
  });
  if (!waiting) return false;
  const sent = await prisma.printOrderEvent.findFirst({
    where: { printOrderId: orderId, eventType: "mails_sent_created" },
    select: { id: true },
  });
  return !sent;
}

/** Sends the 'created' mail of an order the studio has accepted without a
 *  payment, unless the buyer already got it. */
async function mailAcceptedOrderToBuyer(
  orderId: string,
  tenantId: string
): Promise<void> {
  if (!(await buyerMailIsDue(orderId))) return;
  // No marker then: it would say that the buyer has been written to.
  if (!(await canSendExternalMail(tenantId))) return;
  if (!(await claimOrderMail(orderId, "mails_sent_created"))) return;
  void sendOrderMails(orderId, "created").catch((err) =>
    logger.warn({ err, orderId }, "print.order.mail_failed")
  );
}

/** One timeline entry per refund that Stripe is still working on, however
 *  often the studio clicks. */
async function recordPendingRefund(
  orderId: string,
  refundId: string | undefined,
  t: Transition
): Promise<void> {
  const known = await prisma.printOrderEvent.findFirst({
    where: {
      printOrderId: orderId,
      eventType: "refund_pending",
      data: { path: ["refundId"], equals: refundId },
    },
    select: { id: true },
  });
  if (known) return;
  await prisma.printOrderEvent.create({
    data: {
      printOrderId: orderId,
      eventType: "refund_pending",
      actor: t.actor,
      actorUserId: t.actorUserId ?? null,
      data: { refundId } as never,
    },
  });
}

function extractEventData(
  t: Transition,
  previousPaymentMode: string
): Record<string, unknown> | null {
  if (t.type === "approve_cod") {
    return { previousPaymentMode };
  }
  if (t.type === "collect_payment") {
    return {
      paymentMethod: t.paymentMethod,
      paymentReference: t.paymentReference?.trim() || null,
    };
  }
  if (t.type === "mark_shipped") {
    return {
      trackingNumber: t.trackingNumber ?? null,
      trackingCarrier: t.trackingCarrier ?? null,
      trackingUrl: t.trackingUrl ?? null,
    };
  }
  if (t.type === "cancel") return { reason: t.reason ?? null };
  if (t.type === "refund") {
    return { reason: t.reason ?? null, ...(t.external ? { external: true } : {}) };
  }
  return null;
}

// =============================================================================
// Mail-Versand bei Lifecycle-Events
// =============================================================================
/**
 * Versendet die Mails fuer einen Order-Lifecycle-Event:
 *   - created:          Endkunde (Bestellung eingegangen); Studio nur bei
 *                       offline_invoice (siehe studioNewOrderMailTrigger).
 *                       Not sent for an online order that waits for its
 *                       payment
 *   - created_studio:   only the studio half of 'created', when the mail to
 *                       the buyer is withheld
 *   - paid:             Endkunde (Zahlung erhalten); Studio nur bei
 *                       stripe_connect (neue, bezahlte Bestellung). A buyer
 *                       who has not got the order yet gets it here
 *   - paid_studio:      only the studio half of 'paid', for a payment that
 *                       was found long after it was made. The buyer hears
 *                       of it only if they have not got the order yet
 *   - late_payment:     studio only — paid online although the order was no
 *                       longer waiting for it
 *   - shipped / ready_for_pickup: nur Endkunde
 * Mails to the buyer are skipped for studios that may not write to
 * strangers (services/outbound-mail-gate.ts).
 * Wird intern von createOrder() und transitionOrder() aufgerufen.
 * Plus extern vom print-mail-sweeper fuer Webhook-getriggerte paid-
 * Transitions (Stripe).
 */
export async function sendOrderMails(
  orderId: string,
  trigger:
    | "created"
    | "created_studio"
    | "paid"
    | "paid_studio"
    | "late_payment"
    | "shipped"
    | "ready_for_pickup"
): Promise<void> {
  const order = await prisma.printOrder.findUnique({
    where: { id: orderId },
    include: {
      items: { include: { printProductVariant: true, file: true } },
      tenant: { select: { displayName: true, name: true } },
      shippingMethod: true,
    },
  });
  if (!order) return;

  const cfg = await prisma.tenantPrintShopConfig.findUnique({
    where: { tenantId: order.tenantId },
  });

  // Owner-E-Mail holen: erster aktiver Owner-User des Tenants.
  // (Tenant-Modell hat keinen direkten ownerEmail-Field — Owner sind
  // User mit role=owner.)
  const owner = await prisma.user.findFirst({
    where: { tenantId: order.tenantId, role: "owner", status: "active" },
    select: { email: true, locale: true },
    orderBy: { createdAt: "asc" },
  });
  const ownerEmail = owner?.email ?? null;

  const studioName =
    cfg?.studioDisplayName ??
    order.tenant.displayName ??
    order.tenant.name;
  const supportEmail = cfg?.supportEmail ?? ownerEmail ?? "";

  // Adapter fuer OrderLike-Mail-Templates: file hat originalFilename
  const orderForMail = {
    ...order,
    items: order.items.map((i) => ({
      ...i,
      file: { id: i.file.id, filename: i.file.originalFilename },
    })),
  };

  // Studio-Branding einmal aufloesen und an alle drei Print-Mails geben.
  // Ohne eigenes Logo greift darin die Lumio-Bildmarke.
  const mailBranding = await tenantMailBranding(order.tenantId);
  // Gast-Mails: Empfaenger hat kein Konto, Sprache folgt dem Studio.
  const guestLocale = await tenantMailLocale(order.tenantId);
  // Studio-Mail: persoenliche Sprache des Owners, nicht die Kundensprache.
  const ownerLocale = owner
    ? normalizeLocale(owner.locale)
    : instanceMailLocale();

  const mayMailBuyer = await canSendExternalMail(order.tenantId);
  const mailBuyer = async (mail: Omit<MailMessage, "to">) => {
    if (mayMailBuyer) await sendMail({ to: order.guestEmail, ...mail });
  };

  if (trigger === "created" || trigger === "created_studio") {
    // Endkunde: Bestellung eingegangen
    if (trigger === "created") {
      await mailBuyer(
        tmplPrintOrderConfirmGuest({
          branding: mailBranding,
          studioName,
          supportEmail,
          order: orderForMail,
          locale: guestLocale,
        })
      );
    }
    // Studio: Eingang (nur offline_invoice — Stripe-Bestellungen erst bei Zahlung)
    if (
      ownerEmail &&
      studioNewOrderMailTrigger(order.paymentMode) === "created" &&
      (await studioNotifyEnabled(order.tenantId, "print_order"))
    ) {
      await sendMail({
        to: ownerEmail,
        ...tmplPrintOrderNotifyStudio({
          locale: ownerLocale,
          branding: mailBranding,
          studioName,
          order: orderForMail,
          baseUrl: config.PUBLIC_URL,
          paid: false,
        }),
      });
    }
  } else if (trigger === "paid" || trigger === "paid_studio") {
    // Endkunde: Zahlung erhalten.
    if (await buyerMailIsDue(orderId)) {
      await mailBuyer(
        tmplPrintOrderConfirmGuest({
          branding: mailBranding,
          studioName,
          supportEmail,
          order: orderForMail,
          paid: true,
          locale: guestLocale,
        })
      );
    } else if (trigger === "paid") {
      await mailBuyer(
        tmplPrintOrderPaidGuest({
          branding: mailBranding,
          studioName,
          supportEmail,
          order: orderForMail,
          locale: guestLocale,
        })
      );
    }
    // Studio: bezahlte Stripe-Bestellung. Offline-Rechnungen kennt das
    // Studio schon aus der 'created'-Mail (und bestaetigt die Zahlung selbst).
    if (
      ownerEmail &&
      studioNewOrderMailTrigger(order.paymentMode) === "paid" &&
      (await studioNotifyEnabled(order.tenantId, "print_order"))
    ) {
      await sendMail({
        to: ownerEmail,
        ...tmplPrintOrderNotifyStudio({
          locale: ownerLocale,
          branding: mailBranding,
          studioName,
          order: orderForMail,
          baseUrl: config.PUBLIC_URL,
          paid: true,
        }),
      });
    }
  } else if (trigger === "late_payment") {
    if (ownerEmail && (await studioNotifyEnabled(order.tenantId, "print_order"))) {
      await sendMail({
        to: ownerEmail,
        ...tmplPrintOrderNotifyStudio({
          locale: ownerLocale,
          branding: mailBranding,
          studioName,
          order: orderForMail,
          baseUrl: config.PUBLIC_URL,
          latePayment: true,
        }),
      });
    }
  } else if (trigger === "shipped") {
    await mailBuyer(
      tmplPrintOrderShippedGuest({
        branding: mailBranding,
        studioName,
        supportEmail,
        order: orderForMail,
        locale: guestLocale,
      })
    );
  } else if (trigger === "ready_for_pickup") {
    await mailBuyer(
      tmplPrintOrderReadyForPickupGuest({
        branding: mailBranding,
        studioName,
        supportEmail,
        order: orderForMail,
        locale: guestLocale,
      })
    );
  }
}
