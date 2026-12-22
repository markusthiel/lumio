/**
 * Lumio API — Studio-Print-Shop-Routes
 *
 * Verwaltungs-Endpoints fuer den Print-Shop aus Sicht des Studios.
 * ALLE Routes pruefen erst:
 *   1. Eingeloggter User mit role=owner|admin
 *   2. Feature-Flag 'print_shop' aktiv fuer den Tenant
 *
 * Wenn Feature-Flag aus: 404, als waere der ganze Endpunkt nicht
 * existent. Das ist konsequent und schwer zu unterscheiden von einem
 * 'gibt's nicht'-Fall — gewollt.
 *
 * Endpoints:
 *   GET    /print-shop/config           — Tenant-Settings + Connect-Status
 *   PUT    /print-shop/config           — Tenant-Settings updaten
 *   POST   /print-shop/stripe-connect   — Onboarding starten
 *   POST   /print-shop/stripe-connect/refresh — Status sync mit Stripe
 *   DELETE /print-shop/stripe-connect   — Disconnect
 *   GET    /print-shop/providers/available — Provider die der Tenant nutzen kann
 *   GET    /print-shop/providers        — Vom Tenant aktivierte Provider
 *   PUT    /print-shop/providers/:key   — Provider aktivieren/updaten
 *   DELETE /print-shop/providers/:key   — Provider entfernen
 *   GET    /print-shop/products         — Produktkatalog
 *   POST   /print-shop/products         — Produkt anlegen
 *   GET    /print-shop/products/:id     — Detail
 *   PUT    /print-shop/products/:id     — Updaten
 *   DELETE /print-shop/products/:id     — Loeschen
 *   POST   /print-shop/products/:id/variants — Variante hinzufuegen
 *   PUT    /print-shop/variants/:id     — Variante updaten
 *   DELETE /print-shop/variants/:id     — Variante loeschen
 *   GET    /print-shop/shipping-methods — Versandmethoden
 *   POST   /print-shop/shipping-methods — anlegen
 *   PUT    /print-shop/shipping-methods/:id
 *   DELETE /print-shop/shipping-methods/:id
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import { prisma } from "../db.js";
import { contentDisposition } from "../lib/filename.js";
import { unknownCountries } from "../lib/country-codes.js";
import { config } from "../config.js";
import { isFeatureEnabled } from "../services/feature-flags.js";
import {
  getInvoiceSettings,
  getTenantPrintConfig,
  upsertTenantPrintConfig,
  listAvailableProvidersForTenant,
  listTenantProviders,
  setTenantProvider,
  deleteTenantProvider,
} from "../services/print/shop.js";
import {
  startOnboarding,
  syncConnectAccount,
  disconnectAccount,
  getConnectStatus,
} from "../services/print/stripe-connect.js";
import { PrintOrderError } from "../services/print/order-error.js";
import {
  transitionOrder,
  COLLECT_PAYMENT_METHODS,
} from "../services/print/orders.js";
import {
  eAddressLabel,
  invoiceSettingsSchema,
  taxIdLabel,
} from "../services/print/invoice-settings.js";
import {
  buildOrderItemsCsv,
  buildOrderSummaryMarkdown,
  isOrderSummaryAddress,
  type OrderExportRow,
} from "../services/print/order-export.js";
import { requestZipDownload } from "../services/zip.js";
import { presignGet } from "../services/storage.js";
import {
  validateTierLadder,
  deriveReferencePriceCents,
  costTierConsistency,
  type PriceTierInput,
} from "../services/print/pricing-tiers.js";
import {
  analyzeImport,
  buildImportTemplate,
  type ImportProductInput,
} from "../services/print/catalog-import.js";
import { logEvent } from "../services/audit.js";

/** Guard: User muss eingeloggt sein und role owner|admin haben.
 *  Plus: Feature-Flag print_shop muss aktiv sein. */
async function guard(req: FastifyRequest, reply: FastifyReply): Promise<{
  tenantId: string;
  userId: string;
  userEmail: string;
} | null> {
  if (!req.session) {
    reply.status(401).send({ error: "unauthenticated" });
    return null;
  }
  const { user } = req.session;
  if (user.role !== "owner" && user.role !== "admin") {
    reply.status(403).send({ error: "forbidden" });
    return null;
  }
  if (!(await isFeatureEnabled(user.tenantId, "print_shop"))) {
    reply.status(404).send({ error: "not_found" });
    return null;
  }
  return {
    tenantId: user.tenantId,
    userId: user.id,
    userEmail: user.email,
  };
}

/** A tenant may only use a provider it has activated — except
 *  manual_self_print, which is always available. Shared by manual
 *  product creation and the bulk importer so both enforce the same
 *  rule. Returns an error message to send as a 400, or null if OK. */
async function providerActiveError(
  tenantId: string,
  providerKey: string
): Promise<string | null> {
  if (providerKey === "manual_self_print") return null;
  const providerOk = await prisma.tenantPrintProvider.findUnique({
    where: { tenantId_providerKey: { tenantId, providerKey } },
  });
  return providerOk ? null : "Diesen Provider hast du nicht aktiviert.";
}

export async function registerPrintShopRoutes(app: FastifyInstance) {
  // ============================================================================
  // CONFIG
  // ============================================================================

  app.get("/print-shop/config", async (req, reply) => {
    const ctx = await guard(req, reply);
    if (!ctx) return;
    const config_ = await getTenantPrintConfig(ctx.tenantId);
    const connect = await getConnectStatus(ctx.tenantId);
    return { config: config_, stripeConnect: connect };
  });

  const configSchema = z.object({
    enabled: z.boolean().optional(),
    studioDisplayName: z.string().min(1).max(200).nullable().optional(),
    supportEmail: z.string().email().nullable().optional(),
    vatHandling: z.enum(["inclusive", "exclusive"]).optional(),
    defaultVatBps: z.number().int().min(0).max(2500).optional(),
    currency: z.string().length(3).optional(),
    // What the checkout asks customers for beyond name, address and phone —
    // replaced as a whole. See services/print/invoice-settings.ts.
    invoiceSettings: invoiceSettingsSchema.optional(),
    termsUrl: z.string().url().nullable().optional(),
    privacyUrl: z.string().url().nullable().optional(),
  });
  app.put("/print-shop/config", async (req, reply) => {
    const ctx = await guard(req, reply);
    if (!ctx) return;
    const body = configSchema.parse(req.body);
    await upsertTenantPrintConfig(ctx.tenantId, body);
    await logEvent({
      tenantId: ctx.tenantId,
      actorType: "user",
      actorId: ctx.userId,
      action: "print_shop.config.update",
      payload: body,
      ipAddress: req.ip,
    });
    return { ok: true };
  });

  // ============================================================================
  // STRIPE-CONNECT
  // ============================================================================

  app.post("/print-shop/stripe-connect", async (req, reply) => {
    const ctx = await guard(req, reply);
    if (!ctx) return;
    const tenant = await prisma.tenant.findUnique({
      where: { id: ctx.tenantId },
      select: { name: true, displayName: true },
    });
    if (!tenant) return reply.status(404).send({ error: "tenant_not_found" });

    const returnUrl = `${config.PUBLIC_URL.replace(/\/+$/, "")}/studio/print-shop/settings?stripe_return=1`;
    const result = await startOnboarding({
      tenantId: ctx.tenantId,
      tenantName: tenant.displayName ?? tenant.name,
      ownerEmail: ctx.userEmail,
      returnUrl,
      refreshUrl: returnUrl,
    });

    await logEvent({
      tenantId: ctx.tenantId,
      actorType: "user",
      actorId: ctx.userId,
      action: "print_shop.stripe_connect.onboarding_started",
      payload: { stripeAccountId: result.stripeAccountId },
      ipAddress: req.ip,
    });

    return { onboardingUrl: result.onboardingUrl };
  });

  app.post("/print-shop/stripe-connect/refresh", async (req, reply) => {
    const ctx = await guard(req, reply);
    if (!ctx) return;
    const status = await syncConnectAccount(ctx.tenantId);
    return { stripeConnect: status };
  });

  app.delete("/print-shop/stripe-connect", async (req, reply) => {
    const ctx = await guard(req, reply);
    if (!ctx) return;
    const result = await disconnectAccount(ctx.tenantId);
    if (!result.ok) {
      return reply.status(409).send({
        error: "cannot_disconnect",
        message: result.reason,
      });
    }
    await logEvent({
      tenantId: ctx.tenantId,
      actorType: "user",
      actorId: ctx.userId,
      action: "print_shop.stripe_connect.disconnected",
      ipAddress: req.ip,
    });
    return { ok: true };
  });

  // ============================================================================
  // PROVIDERS
  // ============================================================================

  app.get("/print-shop/providers/available", async (req, reply) => {
    const ctx = await guard(req, reply);
    if (!ctx) return;
    const list = await listAvailableProvidersForTenant();
    return {
      providers: list
        .filter(({ globallyEnabled }) => globallyEnabled)
        .map(({ def }) => ({
          key: def.key,
          label: def.label,
          tagline: def.tagline,
          market: def.market,
          stage: def.stage,
          categories: def.categories,
          websiteUrl: def.websiteUrl,
          apiKeyHelpUrl: def.apiKeyHelpUrl,
          credentialFields: def.credentialFields,
        })),
    };
  });

  app.get("/print-shop/providers", async (req, reply) => {
    const ctx = await guard(req, reply);
    if (!ctx) return;
    const list = await listTenantProviders(ctx.tenantId);
    return { providers: list };
  });

  const providerPutSchema = z.object({
    enabled: z.boolean().optional(),
    displayName: z.string().max(200).nullable().optional(),
    credentials: z.record(z.string(), z.string()).optional(),
    isDefault: z.boolean().optional(),
  });
  app.put<{ Params: { key: string } }>(
    "/print-shop/providers/:key",
    async (req, reply) => {
      const ctx = await guard(req, reply);
      if (!ctx) return;
      const body = providerPutSchema.parse(req.body);
      try {
        await setTenantProvider({
          tenantId: ctx.tenantId,
          providerKey: req.params.key,
          ...body,
        });
        await logEvent({
          tenantId: ctx.tenantId,
          actorType: "user",
          actorId: ctx.userId,
          action: "print_shop.provider.upsert",
          targetType: "print_provider",
          targetId: req.params.key,
          payload: {
            enabled: body.enabled,
            isDefault: body.isDefault,
            // Credentials NICHT loggen
            credentialsProvided: body.credentials !== undefined,
          },
          ipAddress: req.ip,
        });
        return { ok: true };
      } catch (err) {
        return reply.status(400).send({
          error: "provider_setup_failed",
          message: err instanceof Error ? err.message : "Fehler",
        });
      }
    }
  );

  app.delete<{ Params: { key: string } }>(
    "/print-shop/providers/:key",
    async (req, reply) => {
      const ctx = await guard(req, reply);
      if (!ctx) return;
      try {
        await deleteTenantProvider(ctx.tenantId, req.params.key);
        await logEvent({
          tenantId: ctx.tenantId,
          actorType: "user",
          actorId: ctx.userId,
          action: "print_shop.provider.delete",
          targetType: "print_provider",
          targetId: req.params.key,
          ipAddress: req.ip,
        });
        return { ok: true };
      } catch (err) {
        return reply.status(409).send({
          error: "cannot_delete",
          message: err instanceof Error ? err.message : "Fehler",
        });
      }
    }
  );

  // ============================================================================
  // PRODUCTS
  // ============================================================================

  app.get("/print-shop/products", async (req, reply) => {
    const ctx = await guard(req, reply);
    if (!ctx) return;
    const products = await prisma.printProduct.findMany({
      where: { tenantId: ctx.tenantId },
      orderBy: [{ displayOrder: "asc" }, { name: "asc" }],
      include: {
        variants: {
          orderBy: [{ displayOrder: "asc" }, { name: "asc" }],
          include: {
            priceTiers: { orderBy: { minQty: "asc" } },
            finishOptions: { orderBy: { displayOrder: "asc" } },
          },
        },
      },
    });
    return { products };
  });

  const productCreateSchema = z.object({
    name: z.string().min(1).max(200),
    description: z.string().max(2000).nullable().optional(),
    providerKey: z.string().min(1),
    providerProductRef: z.string().max(200).nullable().optional(),
    category: z
      .enum([
        "print",
        "canvas",
        "photobook",
        "frame",
        "metal_print",
        "poster",
      ])
      .default("print"),
    vatBpsOverride: z.number().int().min(0).max(2500).nullable().optional(),
    displayOrder: z.number().int().default(0),
    enabled: z.boolean().default(true),
  });
  app.post("/print-shop/products", async (req, reply) => {
    const ctx = await guard(req, reply);
    if (!ctx) return;
    const body = productCreateSchema.parse(req.body);

    const providerErr = await providerActiveError(ctx.tenantId, body.providerKey);
    if (providerErr) {
      return reply.status(400).send({ error: "provider_not_active", message: providerErr });
    }

    const product = await prisma.printProduct.create({
      data: {
        tenantId: ctx.tenantId,
        ...body,
      },
    });
    return { product };
  });

  const productUpdateSchema = productCreateSchema.partial();
  app.put<{ Params: { id: string } }>(
    "/print-shop/products/:id",
    async (req, reply) => {
      const ctx = await guard(req, reply);
      if (!ctx) return;
      const body = productUpdateSchema.parse(req.body);
      const existing = await prisma.printProduct.findFirst({
        where: { id: req.params.id, tenantId: ctx.tenantId },
      });
      if (!existing) return reply.status(404).send({ error: "not_found" });
      const product = await prisma.printProduct.update({
        where: { id: req.params.id },
        data: body,
      });
      return { product };
    }
  );

  app.delete<{ Params: { id: string } }>(
    "/print-shop/products/:id",
    async (req, reply) => {
      const ctx = await guard(req, reply);
      if (!ctx) return;
      const existing = await prisma.printProduct.findFirst({
        where: { id: req.params.id, tenantId: ctx.tenantId },
      });
      if (!existing) return reply.status(404).send({ error: "not_found" });
      // Check ob noch Order-Items darauf zeigen via Variants
      const used = await prisma.printOrderItem.count({
        where: { printProductVariant: { printProductId: req.params.id } },
      });
      if (used > 0) {
        return reply.status(409).send({
          error: "in_use",
          message:
            "Es gibt noch Bestellungen mit Varianten dieses Produkts. Deaktiviere stattdessen (enabled=false).",
        });
      }
      await prisma.printProduct.delete({ where: { id: req.params.id } });
      return { ok: true };
    }
  );

  // ============================================================================
  // VARIANTS
  // ============================================================================

  // Quantity-break price tiers, as sent from the client. Validated as a
  // whole ladder (see services/print/pricing-tiers.ts) before any write —
  // the same validation the bulk importer uses, so manual editing and
  // import can never disagree on what a valid ladder looks like.
  const priceTierInputSchema = z.object({
    minQty: z.number().int().min(1),
    maxQty: z.number().int().min(1).nullable(),
    unitPriceCents: z.number().int().min(0),
    // Optional per-tier cost, all-or-nothing across the ladder — see
    // costTierConsistency() in pricing-tiers.ts. Absent/null on every
    // tier = flat variant.costCents applies throughout, unchanged from
    // today's behavior.
    unitCostCents: z.number().int().min(0).nullable().optional(),
  });

  // Selectable variant options (e.g. frame color) — distinct from the
  // scalar finishType field, see the schema comment on
  // PrintProductVariantFinishOption for why they're a separate concept.
  const finishOptionInputSchema = z.object({
    name: z.string().min(1).max(100),
    sku: z.string().max(200).nullable().optional(),
    priceDeltaCents: z.number().int().default(0),
  });

  const variantCreateSchema = z.object({
    name: z.string().min(1).max(200),
    widthMm: z.number().int().min(1).max(10000),
    heightMm: z.number().int().min(1).max(10000),
    aspectRatio: z.number().positive().nullable().optional(),
    finishType: z.string().max(50).nullable().optional(),
    providerVariantRef: z.string().max(200).nullable().optional(),
    // Required even for a tiered variant — the server overwrites it
    // with the first tier's price on write, but the schema still wants
    // a value up front (kept simple rather than making it conditional).
    priceCents: z.number().int().min(0),
    costCents: z.number().int().min(0).nullable().optional(),
    displayOrder: z.number().int().default(0),
    enabled: z.boolean().default(true),
    // Absent = flat pricing. Present (even empty, on an update) = the
    // client is explicitly setting the tier ladder for this variant.
    priceTiers: z.array(priceTierInputSchema).max(20).optional(),
    // Absent = no selectable finish options. Present (even empty, on an
    // update) = the client is explicitly setting the finish-option list.
    finishOptions: z.array(finishOptionInputSchema).max(20).optional(),
  });

  /** Duplicate finish-option names within one request would violate the
   *  @@unique([printProductVariantId, name]) constraint at write time —
   *  checked here first for a clear 400 instead of a raw Prisma error. */
  function findDuplicateFinishOptionName(
    finishOptions: Array<{ name: string }>
  ): string | null {
    const seen = new Set<string>();
    for (const fo of finishOptions) {
      const trimmed = fo.name.trim();
      if (seen.has(trimmed)) return trimmed;
      seen.add(trimmed);
    }
    return null;
  }
  app.post<{ Params: { id: string } }>(
    "/print-shop/products/:id/variants",
    async (req, reply) => {
      const ctx = await guard(req, reply);
      if (!ctx) return;
      const body = variantCreateSchema.parse(req.body);
      // Product-Ownership pruefen
      const product = await prisma.printProduct.findFirst({
        where: { id: req.params.id, tenantId: ctx.tenantId },
        select: { id: true },
      });
      if (!product) return reply.status(404).send({ error: "not_found" });

      const { priceTiers, finishOptions, ...rest } = body;
      let sortedTiers: PriceTierInput[] | null = null;
      let priceCents = rest.priceCents;
      let costCents = rest.costCents;
      if (priceTiers && priceTiers.length > 0) {
        const validation = validateTierLadder(priceTiers);
        if (!validation.ok) {
          return reply
            .status(400)
            .send({ error: "invalid_price_tiers", message: validation.error });
        }
        const consistency = costTierConsistency(validation.sorted);
        if (consistency === "partial") {
          return reply
            .status(400)
            .send({ error: "partial_cost_tiers", message: "partial_cost_tiers" });
        }
        sortedTiers = validation.sorted;
        priceCents = deriveReferencePriceCents(validation.sorted);
        if (consistency === "all") {
          costCents = validation.sorted[0].unitCostCents ?? null;
        }
      }

      if (finishOptions && finishOptions.length > 0) {
        const dup = findDuplicateFinishOptionName(finishOptions);
        if (dup) {
          return reply.status(400).send({
            error: "duplicate_finish_option_name",
            message: `Finish option name "${dup}" is used more than once.`,
          });
        }
      }

      const variant = await prisma.printProductVariant.create({
        data: {
          printProductId: req.params.id,
          ...rest,
          priceCents,
          costCents,
          ...(sortedTiers
            ? {
                priceTiers: {
                  create: sortedTiers.map((t) => ({
                    minQty: t.minQty,
                    maxQty: t.maxQty,
                    unitPriceCents: t.unitPriceCents,
                    unitCostCents: t.unitCostCents ?? null,
                  })),
                },
              }
            : {}),
          ...(finishOptions && finishOptions.length > 0
            ? {
                finishOptions: {
                  create: finishOptions.map((fo, idx) => ({
                    name: fo.name.trim(),
                    sku: fo.sku?.trim() || null,
                    priceDeltaCents: fo.priceDeltaCents,
                    displayOrder: idx,
                  })),
                },
              }
            : {}),
        },
        include: {
          priceTiers: { orderBy: { minQty: "asc" } },
          finishOptions: { orderBy: { displayOrder: "asc" } },
        },
      });
      return { variant };
    }
  );

  const variantUpdateSchema = variantCreateSchema.partial();
  app.put<{ Params: { id: string } }>(
    "/print-shop/variants/:id",
    async (req, reply) => {
      const ctx = await guard(req, reply);
      if (!ctx) return;
      const body = variantUpdateSchema.parse(req.body);
      // Variant-Ownership pruefen via Product
      const variant = await prisma.printProductVariant.findFirst({
        where: {
          id: req.params.id,
          printProduct: { tenantId: ctx.tenantId },
        },
        select: { id: true },
      });
      if (!variant) return reply.status(404).send({ error: "not_found" });

      const { priceTiers, finishOptions, ...rest } = body;
      const data: Record<string, unknown> = { ...rest };

      if (finishOptions !== undefined) {
        if (finishOptions.length > 0) {
          const dup = findDuplicateFinishOptionName(finishOptions);
          if (dup) {
            return reply.status(400).send({
              error: "duplicate_finish_option_name",
              message: `Finish option name "${dup}" is used more than once.`,
            });
          }
        }
        data.finishOptions = {
          deleteMany: {},
          create: finishOptions.map((fo, idx) => ({
            name: fo.name.trim(),
            sku: fo.sku?.trim() || null,
            priceDeltaCents: fo.priceDeltaCents,
            displayOrder: idx,
          })),
        };
      }

      if (priceTiers !== undefined) {
        if (priceTiers.length > 0) {
          const validation = validateTierLadder(priceTiers);
          if (!validation.ok) {
            return reply
              .status(400)
              .send({ error: "invalid_price_tiers", message: validation.error });
          }
          const consistency = costTierConsistency(validation.sorted);
          if (consistency === "partial") {
            return reply
              .status(400)
              .send({ error: "partial_cost_tiers", message: "partial_cost_tiers" });
          }
          data.priceCents = deriveReferencePriceCents(validation.sorted);
          if (consistency === "all") {
            data.costCents = validation.sorted[0].unitCostCents ?? null;
          }
          data.priceTiers = {
            deleteMany: {},
            create: validation.sorted.map((t) => ({
              minQty: t.minQty,
              maxQty: t.maxQty,
              unitPriceCents: t.unitPriceCents,
              unitCostCents: t.unitCostCents ?? null,
            })),
          };
        } else {
          // Empty array = switch back to flat pricing. The server can
          // no longer derive priceCents from a now-empty ladder, so the
          // client must send one explicitly in the same request.
          if (rest.priceCents === undefined) {
            return reply.status(400).send({
              error: "price_cents_required_for_flat",
              message:
                "Beim Wechsel auf festen Preis muss priceCents mitgeschickt werden.",
            });
          }
          data.priceTiers = { deleteMany: {} };
        }
      }

      const updated = await prisma.printProductVariant.update({
        where: { id: req.params.id },
        data,
        include: {
          priceTiers: { orderBy: { minQty: "asc" } },
          finishOptions: { orderBy: { displayOrder: "asc" } },
        },
      });
      return { variant: updated };
    }
  );

  app.delete<{ Params: { id: string } }>(
    "/print-shop/variants/:id",
    async (req, reply) => {
      const ctx = await guard(req, reply);
      if (!ctx) return;
      const variant = await prisma.printProductVariant.findFirst({
        where: {
          id: req.params.id,
          printProduct: { tenantId: ctx.tenantId },
        },
        select: { id: true },
      });
      if (!variant) return reply.status(404).send({ error: "not_found" });
      const used = await prisma.printOrderItem.count({
        where: { printProductVariantId: req.params.id },
      });
      if (used > 0) {
        return reply.status(409).send({
          error: "in_use",
          message: "Es gibt Bestellungen mit dieser Variante. Deaktiviere stattdessen.",
        });
      }
      await prisma.printProductVariant.delete({ where: { id: req.params.id } });
      return { ok: true };
    }
  );

  // ============================================================================
  // BULK CATALOG IMPORT
  // ============================================================================
  // Loose on presence/nullability so a messy real-world price list can
  // still be parsed and reported on row-by-row (see catalog-import.ts) —
  // but strict on TYPES: a value that's the wrong JSON type (e.g. a
  // string where a number is expected) fails the whole request rather
  // than being silently coerced. The downloadable template shows the
  // expected types, so this is a reasonable baseline contract.

  // Deliberately type-only, no range constraints (.positive(), .min(), a
  // tier-count cap): a value that's merely out of range — zero width,
  // a negative tier price, a 25-tier ladder — must be reported and
  // skipped as ONE broken row by catalog-import.ts, not fail this
  // zod .parse() and 400/500 the entire request out from under every
  // other valid row in the file. Range/ladder validation already lives
  // in pricing-tiers.ts's validateTierLadder() and planVariant() —
  // duplicating it here as a hard parse constraint would just reintroduce
  // the whole-file failure this importer exists to avoid.
  const importTierSchema = z.object({
    minQty: z.number().int(),
    maxQty: z.number().int().nullable(),
    unitPriceEur: z.number(),
    costEur: z.number().nullable().optional(),
  });
  // .max(20) matches the manual variant editor's cap (MAX_FINISH_OPTIONS
  // in products/page.tsx) and priceTierInputSchema's own .max(20) below —
  // an import can't create a variant the Studio editor couldn't then open.
  const importFinishOptionSchema = z.object({
    name: z.string(),
    sku: z.string().nullable().optional(),
    priceDeltaEur: z.number().nullable().optional(),
  });
  const importVariantSchema = z.object({
    name: z.string(),
    widthMm: z.number().nullable().optional(),
    heightMm: z.number().nullable().optional(),
    finishType: z.string().nullable().optional(),
    sku: z.string().nullable().optional(),
    priceEur: z.number().nullable().optional(),
    costEur: z.number().nullable().optional(),
    priceTiers: z.array(importTierSchema).optional(),
    finishOptions: z.array(importFinishOptionSchema).max(20).optional(),
  });
  const importProductSchema = z.object({
    name: z.string(),
    description: z.string().nullable().optional(),
    category: z.string().nullable().optional(),
    sku: z.string().nullable().optional(),
    variants: z.array(importVariantSchema),
  });
  const importBodySchema = z.object({
    providerKey: z.string().min(1),
    // No .min(1): an empty file is a valid (if pointless) import — it
    // should produce a zero-row report, not a 400/500. .max(1000) stays:
    // an overall request-size ceiling is a sanity guard against a
    // pathological payload, not a per-row data-quality judgment.
    products: z.array(importProductSchema).max(1000),
  });

  app.get("/print-shop/import/template", async (req, reply) => {
    const ctx = await guard(req, reply);
    if (!ctx) return;
    reply.header("Content-Type", "application/json; charset=utf-8");
    reply.header(
      "Content-Disposition",
      contentDisposition("attachment", "lumio-print-catalog-template.json")
    );
    return reply.send(JSON.stringify(buildImportTemplate(), null, 2));
  });

  async function runImport(
    req: FastifyRequest,
    reply: FastifyReply,
    dryRun: boolean
  ) {
    const ctx = await guard(req, reply);
    if (!ctx) return;
    const body = importBodySchema.parse(req.body);

    const providerErr = await providerActiveError(ctx.tenantId, body.providerKey);
    if (providerErr) {
      return reply.status(400).send({ error: "provider_not_active", message: providerErr });
    }

    const report = await analyzeImport({
      tenantId: ctx.tenantId,
      providerKey: body.providerKey,
      products: body.products as ImportProductInput[],
      dryRun,
    });

    if (!dryRun) {
      await logEvent({
        tenantId: ctx.tenantId,
        actorType: "user",
        actorId: ctx.userId,
        action: "print_shop.catalog_import.commit",
        payload: { providerKey: body.providerKey, summary: report.summary },
        ipAddress: req.ip,
      });
    }

    return { report };
  }

  app.post("/print-shop/import/preview", (req, reply) => runImport(req, reply, true));
  app.post("/print-shop/import/commit", (req, reply) => runImport(req, reply, false));

  // ============================================================================
  // SHIPPING METHODS
  // ============================================================================

  app.get("/print-shop/shipping-methods", async (req, reply) => {
    const ctx = await guard(req, reply);
    if (!ctx) return;
    const methods = await prisma.shippingMethod.findMany({
      where: { tenantId: ctx.tenantId },
      orderBy: [{ displayOrder: "asc" }, { name: "asc" }],
    });
    return { methods };
  });

  // No .default(...) on any field here: shippingUpdateSchema below
  // derives from this via .partial(), and Zod applies a field's
  // default whenever that key is ABSENT from the input — .partial()
  // only makes the key optional, it doesn't suppress the default. A
  // PUT that omits e.g. `enabled` would otherwise silently reset it to
  // its default (re-enabling a method a studio deliberately disabled),
  // and likewise for `isPickup`, `countries`, `displayOrder`. Defaults
  // for creation are applied explicitly in the POST handler instead.
  const shippingCreateSchema = z.object({
    providerKey: z.string().min(1),
    name: z.string().min(1).max(200),
    priceCents: z.number().int().min(0),
    // Cart subtotal from which this method is free. null = no threshold
    // (an explicit null on PUT clears an existing one). Min 1: a 0 threshold
    // would mean "always free", which is what priceCents = 0 is for.
    freeShippingThresholdCents: z.number().int().min(1).nullable().optional(),
    estimatedDaysMin: z.number().int().min(0).nullable().optional(),
    estimatedDaysMax: z.number().int().min(0).nullable().optional(),
    // Checked against the list of countries in refuseUnknownCountries().
    countries: z.array(z.string().trim().max(100).toUpperCase()).max(300).optional(),
    providerShippingRef: z.string().max(200).nullable().optional(),
    isPickup: z.boolean().optional(),
    enabled: z.boolean().optional(),
    displayOrder: z.number().int().optional(),
  });
  /** Answers with a 400 for entries that are no country. True = answered. */
  const refuseUnknownCountries = (
    countries: string[] | undefined,
    reply: FastifyReply
  ): boolean => {
    const unknown = unknownCountries(countries ?? []);
    if (unknown.length === 0) return false;
    void reply.status(400).send({
      error: "unknown_country",
      message: `Unbekannter Ländercode: ${unknown.join(", ")}`,
    });
    return true;
  };
  app.post("/print-shop/shipping-methods", async (req, reply) => {
    const ctx = await guard(req, reply);
    if (!ctx) return;
    const body = shippingCreateSchema.parse(req.body);
    if (refuseUnknownCountries(body.countries, reply)) return reply;
    const method = await prisma.shippingMethod.create({
      data: {
        tenantId: ctx.tenantId,
        ...body,
        countries: body.countries ?? [],
        isPickup: body.isPickup ?? false,
        enabled: body.enabled ?? true,
        displayOrder: body.displayOrder ?? 0,
      },
    });
    return { method };
  });

  const shippingUpdateSchema = shippingCreateSchema.partial();
  app.put<{ Params: { id: string } }>(
    "/print-shop/shipping-methods/:id",
    async (req, reply) => {
      const ctx = await guard(req, reply);
      if (!ctx) return;
      const body = shippingUpdateSchema.parse(req.body);
      if (refuseUnknownCountries(body.countries, reply)) return reply;
      const existing = await prisma.shippingMethod.findFirst({
        where: { id: req.params.id, tenantId: ctx.tenantId },
      });
      if (!existing) return reply.status(404).send({ error: "not_found" });
      const method = await prisma.shippingMethod.update({
        where: { id: req.params.id },
        data: body,
      });
      return { method };
    }
  );

  app.delete<{ Params: { id: string } }>(
    "/print-shop/shipping-methods/:id",
    async (req, reply) => {
      const ctx = await guard(req, reply);
      if (!ctx) return;
      const existing = await prisma.shippingMethod.findFirst({
        where: { id: req.params.id, tenantId: ctx.tenantId },
      });
      if (!existing) return reply.status(404).send({ error: "not_found" });
      const used = await prisma.printOrder.count({
        where: { shippingMethodId: req.params.id },
      });
      if (used > 0) {
        return reply.status(409).send({
          error: "in_use",
          message: "Es gibt Bestellungen mit dieser Versandmethode. Deaktiviere stattdessen.",
        });
      }
      await prisma.shippingMethod.delete({ where: { id: req.params.id } });
      return { ok: true };
    }
  );

  // ============================================================================
  // ORDERS (Studio-Sicht)
  // ============================================================================

  // GET /print-shop/orders?status=&limit=&cursor=
  app.get<{
    Querystring: { status?: string; limit?: string; cursor?: string };
  }>("/print-shop/orders", async (req, reply) => {
    const ctx = await guard(req, reply);
    if (!ctx) return;
    const limit = Math.min(parseInt(req.query.limit ?? "30", 10) || 30, 100);
    const where: Record<string, unknown> = { tenantId: ctx.tenantId };
    if (req.query.status) where.status = req.query.status;

    const orders = await prisma.printOrder.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: limit + 1,
      ...(req.query.cursor
        ? { skip: 1, cursor: { id: req.query.cursor } }
        : {}),
      select: {
        id: true,
        orderNumber: true,
        guestName: true,
        guestEmail: true,
        totalCents: true,
        currency: true,
        status: true,
        paymentMode: true,
        isPickupDelivery: true,
        invoiceRequested: true,
        providerKey: true,
        createdAt: true,
        paidAt: true,
        shippedAt: true,
        deliveredAt: true,
      },
    });
    const hasMore = orders.length > limit;
    const list = hasMore ? orders.slice(0, limit) : orders;
    return {
      orders: list,
      nextCursor: hasMore ? list[list.length - 1].id : null,
    };
  });

  // GET /print-shop/orders/:id
  app.get<{ Params: { id: string } }>(
    "/print-shop/orders/:id",
    async (req, reply) => {
      const ctx = await guard(req, reply);
      if (!ctx) return;
      const order = await prisma.printOrder.findFirst({
        where: { id: req.params.id, tenantId: ctx.tenantId },
        include: {
          items: {
            include: {
              printProductVariant: {
                include: { printProduct: { select: { name: true } } },
              },
              file: {
                select: {
                  id: true,
                  originalFilename: true,
                  sha256: true,
                  // Fuer die Crop-Anzeige in der Bestellansicht: das Studio
                  // muss sehen, welchen Ausschnitt der Kunde gewaehlt hat
                  // (#55). Bildmasse, damit die normierten Crop-Werte in
                  // Pixel umgerechnet werden koennen, und die web-Rendition
                  // als Vorschau, ueber die das Rechteck gezeichnet wird.
                  width: true,
                  height: true,
                  renditions: {
                    where: { kind: { in: ["web", "preview"] }, page: 0 },
                    select: { kind: true, storageKey: true },
                  },
                },
              },
            },
          },
          shippingMethod: { select: { name: true, priceCents: true } },
          events: { orderBy: { createdAt: "asc" } },
          gallery: { select: { id: true, slug: true, title: true } },
        },
      });
      if (!order) return reply.status(404).send({ error: "not_found" });
      // The hash of the buyer's confirmation token is a secret (#134) and of
      // no use to the studio.
      const { confirmationTokenHash: _tokenHash, ...orderView } = order;
      // Renditions gegen eine signierte Vorschau-URL tauschen — die
      // storageKeys selbst gehoeren nicht ins Frontend.
      const items = await Promise.all(
        order.items.map(async (it) => {
          const { renditions, ...file } = it.file;
          const pick =
            renditions.find((r) => r.kind === "web") ??
            renditions.find((r) => r.kind === "preview");
          const previewUrl = pick ? await presignGet({ key: pick.storageKey }) : null;
          return { ...it, file: { ...file, previewUrl } };
        })
      );
      // The studio's own words for the invoice identifiers, so the order view
      // says "Codice fiscale" where the studio asked for one.
      const invoiceSettings = await getInvoiceSettings(ctx.tenantId);
      return {
        order: { ...orderView, items },
        invoiceLabels: {
          vatNumber: invoiceSettings.vatNumber.label,
          taxId: taxIdLabel(invoiceSettings),
          eAddress: eAddressLabel(invoiceSettings),
        },
      };
    }
  );

  // GET /print-shop/orders/:id/export.csv
  // One row per order item — photo, format, quantity, SKU, price — so
  // a studio doesn't have to retype order details by hand for invoicing.
  app.get<{ Params: { id: string } }>(
    "/print-shop/orders/:id/export.csv",
    async (req, reply) => {
      const ctx = await guard(req, reply);
      if (!ctx) return;
      const order = await prisma.printOrder.findFirst({
        where: { id: req.params.id, tenantId: ctx.tenantId },
        select: {
          orderNumber: true,
          currency: true,
          items: {
            select: {
              quantity: true,
              unitPriceCents: true,
              totalPriceCents: true,
              finishOptionName: true,
              finishOptionSku: true,
              crop: true,
              printProductVariant: {
                select: {
                  name: true,
                  widthMm: true,
                  heightMm: true,
                  providerVariantRef: true,
                  printProduct: { select: { name: true, providerProductRef: true } },
                },
              },
              file: {
                select: { id: true, originalFilename: true, width: true, height: true },
              },
            },
          },
        },
      });
      if (!order) return reply.status(404).send({ error: "not_found" });

      const rows: OrderExportRow[] = order.items.map((it) => ({
        fileId: it.file.id,
        filename: it.file.originalFilename,
        productName: it.printProductVariant.printProduct.name,
        variantName: it.printProductVariant.name,
        widthMm: it.printProductVariant.widthMm,
        heightMm: it.printProductVariant.heightMm,
        finishName: it.finishOptionName,
        crop: (it.crop as OrderExportRow["crop"]) ?? null,
        imageWidth: it.file.width ?? null,
        imageHeight: it.file.height ?? null,
        // Finish SKU (if the selected finish has its own) takes priority
        // over the variant's — same reasoning a differently-stocked frame
        // color needs its own line for invoicing. Then variant, then
        // product (e.g. a bulk-imported family sharing one provider ref).
        sku:
          it.finishOptionSku ??
          it.printProductVariant.providerVariantRef ??
          it.printProductVariant.printProduct.providerProductRef ??
          null,
        quantity: it.quantity,
        unitPriceCents: it.unitPriceCents,
        totalPriceCents: it.totalPriceCents,
      }));

      const csv = buildOrderItemsCsv(order.orderNumber, order.currency, rows);
      reply.header("Content-Type", "text/csv; charset=utf-8");
      reply.header(
        "Content-Disposition",
        contentDisposition("attachment", `${order.orderNumber}.csv`)
      );
      return reply.send(csv);
    }
  );

  // GET /print-shop/orders/:id/export.md
  // Human-readable summary (customer, address, status, items) for a
  // studio's own records or to hand to a lab — same item data as the
  // CSV, plus the order-level context a spreadsheet row can't carry.
  app.get<{ Params: { id: string } }>(
    "/print-shop/orders/:id/export.md",
    async (req, reply) => {
      const ctx = await guard(req, reply);
      if (!ctx) return;
      const order = await prisma.printOrder.findFirst({
        where: { id: req.params.id, tenantId: ctx.tenantId },
        select: {
          orderNumber: true,
          currency: true,
          status: true,
          guestName: true,
          guestEmail: true,
          guestPhone: true,
          guestTaxCode: true,
          customerAddress: true,
          invoiceRequested: true,
          invoiceKind: true,
          invoiceName: true,
          invoiceVatNumber: true,
          invoiceTaxCode: true,
          invoiceEAddress: true,
          billingAddress: true,
          paymentMode: true,
          subtotalCents: true,
          shippingCents: true,
          taxCents: true,
          totalCents: true,
          shippingAddress: true,
          trackingNumber: true,
          trackingCarrier: true,
          trackingUrl: true,
          guestNote: true,
          createdAt: true,
          shippingMethod: { select: { name: true } },
          items: {
            select: {
              quantity: true,
              unitPriceCents: true,
              totalPriceCents: true,
              finishOptionName: true,
              finishOptionSku: true,
              crop: true,
              printProductVariant: {
                select: {
                  name: true,
                  widthMm: true,
                  heightMm: true,
                  providerVariantRef: true,
                  printProduct: { select: { name: true, providerProductRef: true } },
                },
              },
              file: {
                select: { id: true, originalFilename: true, width: true, height: true },
              },
            },
          },
        },
      });
      if (!order) return reply.status(404).send({ error: "not_found" });

      const rows: OrderExportRow[] = order.items.map((it) => ({
        fileId: it.file.id,
        filename: it.file.originalFilename,
        productName: it.printProductVariant.printProduct.name,
        variantName: it.printProductVariant.name,
        widthMm: it.printProductVariant.widthMm,
        heightMm: it.printProductVariant.heightMm,
        finishName: it.finishOptionName,
        crop: (it.crop as OrderExportRow["crop"]) ?? null,
        imageWidth: it.file.width ?? null,
        imageHeight: it.file.height ?? null,
        sku:
          it.finishOptionSku ??
          it.printProductVariant.providerVariantRef ??
          it.printProductVariant.printProduct.providerProductRef ??
          null,
        quantity: it.quantity,
        unitPriceCents: it.unitPriceCents,
        totalPriceCents: it.totalPriceCents,
      }));

      const md = buildOrderSummaryMarkdown(
        {
          orderNumber: order.orderNumber,
          status: order.status,
          guestName: order.guestName,
          guestEmail: order.guestEmail,
          guestPhone: order.guestPhone,
          guestTaxCode: order.guestTaxCode,
          customerAddress: isOrderSummaryAddress(order.customerAddress)
            ? order.customerAddress
            : null,
          invoice: order.invoiceRequested
            ? {
                kind: order.invoiceKind,
                name: order.invoiceName,
                vatNumber: order.invoiceVatNumber,
                taxCode: order.invoiceTaxCode,
                eAddress: order.invoiceEAddress,
                address: isOrderSummaryAddress(order.billingAddress)
                  ? order.billingAddress
                  : null,
              }
            : null,
          paymentMode: order.paymentMode,
          currency: order.currency,
          subtotalCents: order.subtotalCents,
          shippingCents: order.shippingCents,
          taxCents: order.taxCents,
          totalCents: order.totalCents,
          shippingMethodName: order.shippingMethod?.name ?? null,
          // shippingAddress is a Json column — validated rather than
          // blindly cast, so a malformed/unexpected shape degrades to
          // "no address" instead of throwing inside the Markdown builder.
          shippingAddress: isOrderSummaryAddress(order.shippingAddress)
            ? order.shippingAddress
            : null,
          trackingNumber: order.trackingNumber,
          trackingCarrier: order.trackingCarrier,
          trackingUrl: order.trackingUrl,
          guestNote: order.guestNote,
          createdAt: order.createdAt.toISOString(),
        },
        rows
      );
      reply.header("Content-Type", "text/markdown; charset=utf-8");
      reply.header(
        "Content-Disposition",
        contentDisposition("attachment", `${order.orderNumber}.md`)
      );
      return reply.send(md);
    }
  );

  // POST /print-shop/orders/:id/export-zip
  // Bundles every photo in the order into one ZIP, reusing the same
  // async build/cache pipeline as the existing gallery-wide Studio ZIP
  // (apps/api/src/services/zip.ts) — no separate download infra. The
  // resulting zipId is polled/downloaded via the existing generic
  // GET /galleries/:id/download/zip/:zipId route, which looks a ZIP up
  // by (galleryId, zipId) alone, regardless of which endpoint created it.
  app.post<{ Params: { id: string } }>(
    "/print-shop/orders/:id/export-zip",
    async (req, reply) => {
      const ctx = await guard(req, reply);
      if (!ctx) return;
      const order = await prisma.printOrder.findFirst({
        where: { id: req.params.id, tenantId: ctx.tenantId },
        select: {
          id: true,
          galleryId: true,
          orderNumber: true,
          items: { select: { fileId: true } },
        },
      });
      if (!order) return reply.status(404).send({ error: "not_found" });

      // variant "print" (#55): eine Datei PRO BESTELLZEILE, der gerenderte
      // Crop statt des Originals. Frueher wurden hier die distinct fileIds
      // als Originale gepackt — der vom Kunden gewaehlte Ausschnitt kam
      // nie beim Studio an. Der Worker liest die Zeilen der Bestellung
      // selbst (fileIds daher null): dieselbe Datei kann zweimal mit
      // verschiedenem Crop vorkommen, das laesst sich per fileId nicht
      // ausdruecken. Zeilen ohne gerenderte Datei landen als Original
      // mit _UNCROPPED-Suffix im ZIP, damit nichts stillschweigend fehlt.
      const zipDownload = await requestZipDownload({
        tenantId: ctx.tenantId,
        galleryId: order.galleryId,
        accessId: null,
        source: "studio",
        fileIds: null,
        variant: "print",
        printOrderId: order.id,
        label: `print_order_${order.orderNumber}`,
      });
      return reply.status(202).send({
        id: zipDownload.id,
        status: zipDownload.status,
        fileCount: order.items.length,
        galleryId: order.galleryId,
      });
    }
  );

  // GET /print-shop/orders/:id/items/:itemId/print-file
  // Redirect auf die gerenderte, zugeschnittene Druckdatei einer Zeile
  // (#55). 404, wenn (noch) keine existiert — das Frontend zeigt den
  // Link nur, wenn printFileKey gesetzt ist, der 404 ist also der Fall
  // "Rendering zwischen Seitenaufruf und Klick geloescht", nicht der
  // Normalfall. Kein Fallback aufs Original: der Aufrufer will
  // ausdruecklich die geschnittene Datei, und ein stilles Original an
  // dieser Stelle waere genau der Fehler, den #55 beschreibt.
  app.get<{ Params: { id: string; itemId: string } }>(
    "/print-shop/orders/:id/items/:itemId/print-file",
    async (req, reply) => {
      const ctx = await guard(req, reply);
      if (!ctx) return;
      const item = await prisma.printOrderItem.findFirst({
        where: {
          id: req.params.itemId,
          printOrderId: req.params.id,
          printOrder: { tenantId: ctx.tenantId },
        },
        select: { printFileKey: true, file: { select: { originalFilename: true } } },
      });
      if (!item?.printFileKey) return reply.status(404).send({ error: "not_found" });
      const fn = item.file.originalFilename;
      const dot = fn.lastIndexOf(".");
      const stem = dot > 0 ? fn.slice(0, dot) : fn;
      const url = await presignGet({
        key: item.printFileKey,
        ttlSeconds: 300,
        responseContentDisposition: contentDisposition("attachment", `${stem}_print.jpg`),
      });
      return reply.redirect(url, 302);
    }
  );

  // POST /print-shop/orders/:id/transitions
  // Body: { type, trackingNumber?, trackingCarrier?, trackingUrl?, reason?, paymentReference? }
  const transitionSchema = z.object({
    type: z.enum([
      "mark_paid",
      "approve_cod",
      "collect_payment",
      "mark_in_production",
      "mark_shipped",
      "mark_ready_for_pickup",
      "mark_delivered",
      "cancel",
      "refund",
    ]),
    trackingNumber: z.string().max(200).optional(),
    trackingCarrier: z.string().max(100).optional(),
    trackingUrl: z.string().url().optional(),
    reason: z.string().max(500).optional(),
    // 'refund' only: the money was given back outside Lumio.
    external: z.boolean().optional(),
    // Required (non-blank) by transitionOrder() when marking an
    // offline_invoice order paid — validated there via
    // isMissingRequiredPaymentReference(), not here, since it depends
    // on the order's paymentMode. No .min(1) here: that would reject
    // paymentReference: "" for every OTHER transition too (e.g. a
    // stripe_connect mark_paid, or an unrelated cancel/refund that
    // happens to include the field), not just the one case that
    // actually needs a non-blank value.
    paymentReference: z.string().max(200).optional(),
    // Required by 'collect_payment' (checked below).
    paymentMethod: z.enum(COLLECT_PAYMENT_METHODS).optional(),
  });
  app.post<{ Params: { id: string } }>(
    "/print-shop/orders/:id/transitions",
    async (req, reply) => {
      const ctx = await guard(req, reply);
      if (!ctx) return;
      const body = transitionSchema.parse(req.body);
      const order = await prisma.printOrder.findFirst({
        where: { id: req.params.id, tenantId: ctx.tenantId },
        select: { id: true },
      });
      if (!order) return reply.status(404).send({ error: "not_found" });
      if (body.type === "collect_payment" && !body.paymentMethod) {
        return reply.status(400).send({
          error: "transition_failed",
          message: "paymentMethod erforderlich",
        });
      }
      try {
        await transitionOrder(
          req.params.id,
          {
          type: body.type,
          actor: "studio",
          actorUserId: ctx.userId,
          ...(body.type === "collect_payment"
            ? {
                paymentMethod: body.paymentMethod!,
                paymentReference: body.paymentReference,
              }
            : {}),
          ...(body.type === "mark_shipped"
            ? {
                trackingNumber: body.trackingNumber,
                trackingCarrier: body.trackingCarrier,
                trackingUrl: body.trackingUrl,
              }
            : {}),
          ...(body.type === "cancel" || body.type === "refund"
            ? { reason: body.reason }
            : {}),
          ...(body.type === "refund" ? { external: body.external } : {}),
          ...(body.type === "mark_paid"
            ? { paymentReference: body.paymentReference }
            : {}),
          } as Parameters<typeof transitionOrder>[1]
        );
        await logEvent({
          tenantId: ctx.tenantId,
          actorType: "user",
          actorId: ctx.userId,
          action: `print_shop.order.${body.type}`,
          targetType: "print_order",
          targetId: req.params.id,
          payload: body as Record<string, unknown>,
          ipAddress: req.ip,
        });
        return { ok: true };
      } catch (err) {
        if (err instanceof PrintOrderError) {
          return reply.status(409).send({ error: err.code, message: err.message });
        }
        return reply.status(400).send({
          error: "transition_failed",
          message: err instanceof Error ? err.message : "Fehler",
        });
      }
    }
  );

  // POST /print-shop/orders/:id/note
  app.post<{ Params: { id: string } }>(
    "/print-shop/orders/:id/note",
    async (req, reply) => {
      const ctx = await guard(req, reply);
      if (!ctx) return;
      const body = z.object({ note: z.string().max(2000) }).parse(req.body);
      const order = await prisma.printOrder.findFirst({
        where: { id: req.params.id, tenantId: ctx.tenantId },
        select: { id: true },
      });
      if (!order) return reply.status(404).send({ error: "not_found" });
      await prisma.printOrder.update({
        where: { id: req.params.id },
        data: {
          studioNote: body.note,
          events: {
            create: {
              eventType: "note_added",
              actor: "studio",
              actorUserId: ctx.userId,
              data: { note: body.note } as never,
            },
          },
        },
      });
      return { ok: true };
    }
  );
}
