/**
 * Lumio API — Billing Routes
 *
 * Sprint 1: read-only Endpoints für Usage + Plan-Informationen.
 * Sprint 2: Stripe-Integration für Checkout, Subscription-Updates,
 *           Webhooks etc. — die TODO-Stubs hier bleiben für Sprint 2.
 *
 * Routen:
 *   GET    /billing/plans              — verfügbare Pläne (öffentlich)
 *   GET    /billing/usage              — aktueller Verbrauch + Limits (Auth)
 *   GET    /billing/subscription       — aktuelle Subscription (Auth)
 *
 * Sprint 2 ergänzt:
 *   POST   /billing/subscription       — Plan abonnieren → Stripe-Checkout
 *   PUT    /billing/storage-packs      — Anzahl der Storage Packs ändern
 *   POST   /billing/subscription/cancel
 *   POST   /billing/subscription/reactivate — Geplante Kündigung zurücknehmen
 *   POST   /billing/portal             — Stripe-Customer-Portal-Link
 *   POST   /billing/webhook            — Stripe-Webhook-Empfänger
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type Stripe from "stripe";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../db.js";
import { logEvent } from "../services/audit.js";
import { config } from "../config.js";
import { getTenantUsage } from "../services/usage.js";
import { PLANS, STORAGE_ADDON, effectiveStorageBytes, type PlanSlug } from "../services/plans.js";
import { getStripe, isStripeEnabled } from "../services/stripe-client.js";
import {
  endTrialNow,
  ensureStripeCustomer,
  findRunningSubscription,
  hasMissingPayment,
  isPaymentMissing,
  suspendedPortalConfiguration,
} from "../services/stripe-service.js";
import { enqueue, Queues } from "../services/queue.js";
import {
  MAX_STORAGE_PACKS,
  StoragePackPriceMissing,
  packsForInterval,
  setStoragePacks,
} from "../services/storage-packs.js";

/**
 * Bestimmt die Origin (proto://host), zu der Stripe nach Checkout bzw.
 * Customer-Portal zurückleiten soll.
 *
 * KRITISCH für Multi-Tenant: Tenants laufen auf eigenen Hosts
 * (<slug>.LUMIO_DOMAIN_BASE oder Custom-Domain). Das Session-Cookie ist
 * host-only (kein `domain`-Attribut). Leitet Stripe auf einen ANDEREN Host
 * zurück als den, auf dem der User eingeloggt ist (z.B. fix auf
 * studio.lumio-cloud.de statt thiel.lumio-cloud.de), fehlt dort das Cookie
 * und der User landet ausgeloggt mit "authentication required".
 *
 * Deshalb spiegeln wir den Host des eingehenden Requests zurück — aber nur,
 * wenn er nachweislich zu Lumio gehört (gegen Host-Header-Spoofing /
 * Open-Redirect):
 *   - exakt LUMIO_DOMAIN_BASE oder eine Subdomain davon, oder
 *   - die Custom-Domain genau dieses Tenants.
 * Andernfalls Fallback auf STRIPE_RETURN_URL_BASE (alter Default).
 */
function tenantReturnOrigin(
  req: FastifyRequest,
  customDomain?: string | null
): string {
  const host = (req.headers.host ?? "").split(":")[0].toLowerCase();
  const base = config.LUMIO_DOMAIN_BASE?.toLowerCase();
  const fwdProto = req.headers["x-forwarded-proto"];
  const proto =
    (typeof fwdProto === "string" ? fwdProto.split(",")[0].trim() : "") ||
    (config.NODE_ENV === "production" ? "https" : "http");
  const allowed =
    !!host &&
    ((!!base && (host === base || host.endsWith("." + base))) ||
      (!!customDomain && host === customDomain.toLowerCase()));
  return allowed ? `${proto}://${host}` : config.STRIPE_RETURN_URL_BASE;
}

/**
 * The portal configuration for a studio that has to pay first. Answers 502 and
 * returns null if Stripe refuses it: the default portal may offer plan changes.
 */
async function portalWithoutPlanChange(
  req: FastifyRequest,
  reply: FastifyReply
): Promise<string | null> {
  try {
    return await suspendedPortalConfiguration();
  } catch (err) {
    req.log.error({ err, tenantId: req.tenantId }, "billing.portal_configuration_failed");
    reply.status(502).send({
      error: "portal_unavailable",
      message: "The Stripe portal cannot be opened right now. Please try again later.",
    });
    return null;
  }
}

export async function registerBillingRoutes(app: FastifyInstance) {
  // -------------------------------------------------------------------------
  // GET /billing/plans
  // -------------------------------------------------------------------------
  // Listet die buchbaren Pläne — wird für die Pricing-Seite und den
  // Sign-Up-Flow genutzt. Öffentlich, keine Auth nötig.
  app.get("/billing/plans", async () => {
    const slugs: PlanSlug[] = ["start", "solo", "studio", "pro"];
    return {
      plans: slugs.map((slug) => ({
        slug,
        ...PLANS[slug],
        // Infinity ist nicht JSON-serialisierbar — als null ausliefern,
        // Frontend interpretiert null als "unbegrenzt".
        activeGalleries:
          PLANS[slug].activeGalleries === Number.POSITIVE_INFINITY
            ? null
            : PLANS[slug].activeGalleries,
        customDomains:
          PLANS[slug].customDomains === Number.POSITIVE_INFINITY
            ? null
            : PLANS[slug].customDomains,
      })),
      storageAddon: STORAGE_ADDON,
      taxInclusive: config.STRIPE_TAX_BEHAVIOR === "inclusive",
    };
  });

  // -------------------------------------------------------------------------
  // GET /billing/usage
  // -------------------------------------------------------------------------
  app.get("/billing/usage", async (req, reply) => {
    const s = req.requireAuth();
    void s;
    if (!req.tenantId) {
      return reply.status(401).send({ error: "tenant_unknown" });
    }
    const usage = await getTenantUsage(req.tenantId);
    return {
      plan: {
        slug: usage.planSlug,
        ...usage.plan,
        activeGalleries:
          usage.plan.activeGalleries === Number.POSITIVE_INFINITY
            ? null
            : usage.plan.activeGalleries,
        customDomains:
          usage.plan.customDomains === Number.POSITIVE_INFINITY
            ? null
            : usage.plan.customDomains,
      },
      subscriptionStatus: usage.subscriptionStatus,
      storageAddonGib: usage.storageAddonGib,
      storage: {
        usedBytes: usage.storageBytesUsed.toString(),
        limitBytes: usage.storageLimitBytes.toString(),
        breakdown: {
          originalsBytes: usage.storageBreakdown.originalsBytes.toString(),
          renditionsBytes: usage.storageBreakdown.renditionsBytes.toString(),
        },
      },
      galleries: {
        active: usage.activeGalleries,
        total: usage.totalGalleries,
      },
      customDomains: usage.customDomainsUsed,
      brandings: usage.brandingsUsed,
      teamMembers: usage.teamMembers,
      trialEndsAt: usage.trialEndsAt?.toISOString() ?? null,
      readOnlySince: usage.readOnlySince?.toISOString() ?? null,
    };
  });

  // -------------------------------------------------------------------------
  // GET /billing/subscription
  // -------------------------------------------------------------------------
  app.get("/billing/subscription", async (req, reply) => {
    const s = req.requireAuth();
    void s;
    if (!req.tenantId) {
      return reply.status(401).send({ error: "tenant_unknown" });
    }
    const sub = await prisma.billingSubscription.findUnique({
      where: { tenantId: req.tenantId },
      include: { plan: true },
    });
    if (!sub) {
      return reply.status(404).send({ error: "no_subscription" });
    }
    // Trial-Restlaufzeit in Tagen, gerundet. Wenn schon vorbei: 0.
    let trialDaysRemaining: number | null = null;
    if (sub.trialEndsAt) {
      const msLeft = sub.trialEndsAt.getTime() - Date.now();
      trialDaysRemaining = Math.max(0, Math.ceil(msLeft / 86400000));
    }
    // Tage seit Read-only — UI kann damit den 30-Tage-Countdown zur
    // Suspension zeigen ("noch 12 Tage bis zur Archivierung").
    let readOnlyDays: number | null = null;
    if (sub.readOnlySince) {
      readOnlyDays = Math.floor(
        (Date.now() - sub.readOnlySince.getTime()) / 86400000
      );
    }
    return {
      planSlug: sub.plan.slug,
      planName: sub.plan.name,
      status: sub.status,
      billingInterval: sub.billingInterval,
      currentPeriodStart: sub.currentPeriodStart?.toISOString() ?? null,
      currentPeriodEnd: sub.currentPeriodEnd?.toISOString() ?? null,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      trialEndsAt: sub.trialEndsAt?.toISOString() ?? null,
      trialDaysRemaining,
      readOnlySince: sub.readOnlySince?.toISOString() ?? null,
      readOnlyDays,
      storageAddonGib: sub.storageAddonGib,
      hasStripeId: Boolean(sub.stripeSubscriptionId),
      // Plan-Limits für UI-Anzeige (Storage-Bar, Galerie-Counter)
      limits: {
        storageGib: sub.plan.storageGib,
        galleriesMax: sub.plan.galleriesMax,
        customDomain: sub.plan.customDomain,
        watermarking: sub.plan.watermarking,
        priceMonthlyCents: sub.plan.priceMonthlyCents,
        priceYearlyCents: sub.plan.priceYearlyCents,
        currency: sub.plan.currency,
      },
    };
  });

  // -------------------------------------------------------------------------
  // POST /billing/subscription
  // -------------------------------------------------------------------------
  // Plan-Upgrade oder erstmaliges Abonnement nach Trial. Tenant muss
  // eingeloggt sein, gibt seinen Wunsch-Plan an, kriegt eine Stripe-
  // Checkout-URL zurück. Bei bestehender Subscription = Upgrade-Flow
  // (Stripe rechnet Proration automatisch).
  //
  // Body: { plan: "solo"|"studio"|"pro", interval: "monthly"|"yearly" }
  app.post("/billing/subscription", async (req, reply) => {
    const s = req.requireOwner();
    if (!req.tenantId) {
      return reply.status(400).send({ error: "no_tenant" });
    }
    if (!isStripeEnabled()) {
      return reply.status(503).send({ error: "billing_disabled" });
    }

    const body = z
      .object({
        plan: z.enum(["start", "solo", "studio", "pro"]),
        interval: z.enum(["monthly", "yearly"]).default("monthly"),
      })
      .safeParse(req.body);
    if (!body.success) {
      return reply.status(400).send({
        error: "invalid_input",
        issues: body.error.issues,
      });
    }

    const plan = await prisma.billingPlan.findUnique({
      where: { slug: body.data.plan },
    });
    if (!plan) {
      return reply.status(500).send({ error: "plan_not_configured" });
    }
    const priceId =
      body.data.interval === "yearly"
        ? plan.stripePriceIdYearly
        : plan.stripePriceIdMonthly;
    if (!priceId) {
      return reply.status(500).send({ error: "price_not_configured" });
    }

    // Stripe-Customer sicherstellen (idempotent — bei bestehendem
    // Tenant fast immer schon angelegt vom Sign-up)
    const customerId = await ensureStripeCustomer(req.tenantId);

    // Host des Tenants für die Stripe-Rücksprung-URLs (Cookie bleibt erhalten).
    const checkoutTenant = await prisma.tenant.findUnique({
      where: { id: req.tenantId },
      select: { customDomain: true },
    });
    const returnBase = tenantReturnOrigin(req, checkoutTenant?.customDomain);

    // Bestehende Subscription? → Update-Flow direkt, KEINE Checkout-
    // Session. Stripe rechnet Proration automatisch.
    const existing = await prisma.billingSubscription.findUnique({
      where: { tenantId: req.tenantId },
      select: {
        stripeSubscriptionId: true,
        stripePlanItemId: true,
        status: true,
        billingInterval: true,
        plan: { select: { slug: true } },
      },
    });

    // Has to pay before anything else. Changing the plan charges nothing now,
    // and the credit of a cheaper plan could even settle the open invoice. A
    // new checkout next to a running subscription would charge twice.
    const mustPayFirst = s.billingOnly;
    const runsInOurDb =
      !!existing?.stripeSubscriptionId &&
      !!existing.stripePlanItemId &&
      ["active", "trialing", "past_due"].includes(existing.status);
    const running = mustPayFirst
      ? ((await findRunningSubscription(
          req.tenantId,
          customerId,
          existing?.stripeSubscriptionId ?? null
        )) ?? (runsInOurDb ? "open_invoice" : null))
      : null;
    if (running === "payment_processing") {
      return reply.status(409).send({
        error: running,
        message: "A plan was already booked and the payment is still being processed.",
      });
    }

    // Past due, locked for it or not: the open invoice comes first, for the
    // same reason. Otherwise a plan change could settle it without a payment
    // before the studio is ever locked. Stripe is asked as well, because the
    // webhook that reports the missing payment can be late.
    const stored =
      existing?.stripeSubscriptionId &&
      ["active", "trialing", "past_due"].includes(existing.status)
        ? await getStripe().subscriptions.retrieve(existing.stripeSubscriptionId, {
            expand: ["latest_invoice"],
          })
        : null;
    if (
      stored &&
      (existing?.status === "past_due" || isPaymentMissing(stored.status))
    ) {
      const stripe = getStripe();
      const invoice = stored.latest_invoice;
      if (
        typeof invoice === "object" &&
        invoice?.status === "open" &&
        invoice.hosted_invoice_url
      ) {
        return { checkoutUrl: invoice.hosted_invoice_url };
      }
      const configuration = await portalWithoutPlanChange(req, reply);
      if (!configuration) return reply;
      const portal = await stripe.billingPortal.sessions.create({
        customer: customerId,
        configuration,
        return_url: `${returnBase}/studio/billing`,
      });
      return { checkoutUrl: portal.url };
    }

    if (running === "open_invoice") {
      return reply.status(409).send({
        error: running,
        message:
          "There is an open invoice. Pay it in the Stripe portal to reactivate the studio.",
      });
    }

    if (
      existing?.stripeSubscriptionId &&
      existing?.stripePlanItemId &&
      ["active", "trialing", "past_due"].includes(existing.status)
    ) {
      // Direct Item-Update — Stripe lässt es proraten + die nächste
      // Invoice spiegelt die Differenz. Webhook updated dann unsere DB.
      const stripe = getStripe();
      await stripe.subscriptions.update(existing.stripeSubscriptionId, {
        items: [
          {
            id: existing.stripePlanItemId,
            price: priceId,
          },
          ...(stored ? await packsForInterval(stripe, stored, body.data.interval) : []),
        ],
        proration_behavior: "create_prorations",
      });

      app.log.info(
        {
          tenantId: req.tenantId,
          userId: s.user.id,
          newPlan: body.data.plan,
          newInterval: body.data.interval,
        },
        "billing.plan_changed_in_place"
      );
      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: s.user.id,
        action: "billing.plan_changed",
        targetType: "tenant",
        targetId: req.tenantId,
        payload: {
          plan: body.data.plan,
          interval: body.data.interval,
          previousPlan: existing.plan.slug,
          previousInterval: existing.billingInterval,
          duringTrial: existing.status === "trialing",
        },
        ipAddress: req.ip,
      });
      return {
        upgraded: true,
        message: "Plan-Wechsel sofort wirksam. Rechnung folgt anteilig.",
      };
    }

    // Sonst: neue Checkout-Session (für nicht-aktive oder gar nicht
    // existente Subscription). Trial gibt's bei manuellem Upgrade
    // nicht mehr.
    const stripe = getStripe();
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customerId,
      // Siehe signup.ts: notwendig damit Stripe Tax die im Checkout
      // eingegebene Adresse für die MwSt-Berechnung verwenden kann.
      customer_update: {
        address: "auto",
        name: "auto",
      },
      line_items: [{ price: priceId, quantity: 1 }],
      subscription_data: {
        metadata: { lumio_tenant_id: req.tenantId },
      },
      payment_method_collection: "always",
      automatic_tax: { enabled: true },
      tax_id_collection: { enabled: true },
      billing_address_collection: "required",
      allow_promotion_codes: true,
      success_url: `${returnBase}/studio/billing?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${returnBase}/studio/billing`,
      metadata: {
        lumio_tenant_id: req.tenantId,
      },
    });

    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "billing.checkout_started",
      targetType: "tenant",
      targetId: req.tenantId,
      payload: { plan: body.data.plan, interval: body.data.interval },
      ipAddress: req.ip,
    });
    return { checkoutUrl: session.url, sessionId: session.id };
  });

  // -------------------------------------------------------------------------
  // PUT /billing/storage-packs
  // -------------------------------------------------------------------------
  // Sets how many storage packs the subscription has; 0 removes them. Only
  // for a paid subscription: in the trial the storage would be free.
  app.put("/billing/storage-packs", async (req, reply) => {
    const s = req.requireOwner();
    if (!req.tenantId) {
      return reply.status(400).send({ error: "no_tenant" });
    }
    if (!isStripeEnabled()) {
      return reply.status(503).send({ error: "billing_disabled" });
    }
    const body = z
      .object({ packs: z.number().int().min(0).max(MAX_STORAGE_PACKS) })
      .safeParse(req.body);
    if (!body.success) {
      return reply.status(400).send({ error: "invalid_input", issues: body.error.issues });
    }
    const { packs } = body.data;

    const existing = await prisma.billingSubscription.findUnique({
      where: { tenantId: req.tenantId },
      select: { stripeSubscriptionId: true },
    });
    if (!existing?.stripeSubscriptionId) {
      return reply.status(409).send({
        error: "no_paid_plan",
        message: "Zusätzlicher Speicher ist mit einem bezahlten Plan buchbar.",
      });
    }
    // Stripe and not our database: the webhook can be late.
    const stripe = getStripe();
    const sub = await stripe.subscriptions.retrieve(existing.stripeSubscriptionId);
    if (isPaymentMissing(sub.status)) {
      return reply.status(409).send({
        error: "open_invoice",
        message: "Es ist noch eine Rechnung offen. Bezahle sie zuerst im Stripe-Portal.",
      });
    }
    if (sub.status !== "active") {
      return reply.status(409).send({
        error: "no_paid_plan",
        message: "Zusätzlicher Speicher ist mit einem bezahlten Plan buchbar.",
      });
    }

    const usage = await getTenantUsage(req.tenantId);
    const gib = packs * STORAGE_ADDON.gibPerUnit;
    if (
      gib < usage.storageAddonGib &&
      usage.storageBytesUsed > effectiveStorageBytes(usage.plan, gib)
    ) {
      return reply.status(409).send({
        error: "storage_in_use",
        message: "Dein Studio belegt mehr Speicher, als danach übrig wäre. Lösche zuerst Dateien.",
      });
    }

    let result: Awaited<ReturnType<typeof setStoragePacks>>;
    try {
      result = await setStoragePacks(stripe, sub, packs);
    } catch (err) {
      if (err instanceof StoragePackPriceMissing) {
        req.log.error({ err }, "billing.storage_pack_price_missing");
        return reply.status(500).send({ error: "price_not_configured" });
      }
      // Declined, or the bank wants a confirmation. Nothing was booked.
      if ((err as { statusCode?: number }).statusCode === 402) {
        req.log.info({ err, tenantId: req.tenantId }, "billing.storage_packs_declined");
        return reply.status(402).send({
          error: "payment_declined",
          message: "Die Zahlung hat nicht geklappt, es wurde nichts gebucht.",
        });
      }
      throw err;
    }

    // The webhook writes the same a few seconds later.
    await prisma.billingSubscription.updateMany({
      where: { tenantId: req.tenantId, stripeSubscriptionId: sub.id },
      data: { storageAddonGib: gib, stripeStorageAddonItemId: result.itemId },
    });
    if (result.previous !== packs) {
      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: s.user.id,
        action: "billing.storage_packs_changed",
        targetType: "tenant",
        targetId: req.tenantId,
        payload: { packs, previousPacks: result.previous, storageAddonGib: gib },
        ipAddress: req.ip,
      });
    }
    return { packs, storageAddonGib: gib };
  });

  // -------------------------------------------------------------------------
  // POST /billing/subscription/end-trial
  // -------------------------------------------------------------------------
  // Beendet eine laufende Trial sofort → Stripe zieht die erste Zahlung
  // umgehend über die hinterlegte Karte ein (statt erst am Tag 14). Nur
  // für trialing-Subscriptions MIT Karte. Kartenlose Trials bekommen
  // no_payment_method und sollen den regulären Checkout öffnen (der zahlt
  // ohnehin sofort ohne Trial).
  app.post("/billing/subscription/end-trial", async (req, reply) => {
    const s = req.requireOwner();
    if (!req.tenantId) {
      return reply.status(400).send({ error: "no_tenant" });
    }
    if (!isStripeEnabled()) {
      return reply.status(503).send({ error: "stripe_disabled" });
    }
    const result = await endTrialNow(req.tenantId);
    if (!result.ok) {
      const codeMap: Record<string, number> = {
        no_subscription: 404,
        no_payment_method: 409,
        not_trialing: 409,
        stripe_error: 502,
      };
      return reply.status(codeMap[result.reason] ?? 400).send({
        error: result.reason,
        message: result.message,
      });
    }
    app.log.info(
      { tenantId: req.tenantId, status: result.status },
      "billing.trial_ended_early"
    );
    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "billing.trial_ended_early",
      targetType: "tenant",
      targetId: req.tenantId,
      // past_due: the first payment did not go through.
      payload: { status: result.status },
      ipAddress: req.ip,
    });
    return { started: true, status: result.status };
  });

  // -------------------------------------------------------------------------
  // POST /billing/subscription/reactivate
  // -------------------------------------------------------------------------
  // Nimmt eine geplante Kündigung zurück (setzt cancel_at_period_end in
  // Stripe auf false). Nur möglich solange die Subscription noch im
  // current_period läuft — nach Ablauf hat Stripe die Subscription
  // bereits gelöscht und der Tenant braucht einen kompletten Neu-Abo.
  app.post("/billing/subscription/reactivate", async (req, reply) => {
    const s = req.requireOwner();
    if (!req.tenantId) {
      return reply.status(400).send({ error: "no_tenant" });
    }
    if (!isStripeEnabled()) {
      return reply.status(503).send({ error: "billing_disabled" });
    }

    const sub = await prisma.billingSubscription.findUnique({
      where: { tenantId: req.tenantId },
    });
    if (!sub?.stripeSubscriptionId) {
      return reply.status(404).send({ error: "no_stripe_subscription" });
    }
    if (!sub.cancelAtPeriodEnd) {
      return reply.status(400).send({ error: "not_pending_cancel" });
    }

    const stripe = getStripe();
    await stripe.subscriptions.update(sub.stripeSubscriptionId, {
      cancel_at_period_end: false,
    });
    await prisma.billingSubscription.update({
      where: { tenantId: req.tenantId },
      data: { cancelAtPeriodEnd: false },
    });

    app.log.info(
      { tenantId: req.tenantId },
      "billing.subscription.reactivated"
    );
    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "billing.cancellation_revoked",
      targetType: "tenant",
      targetId: req.tenantId,
      ipAddress: req.ip,
    });
    return { reactivated: true };
  });

  // -------------------------------------------------------------------------
  // POST /billing/portal
  // -------------------------------------------------------------------------
  // Customer Portal — Stripe-hostet alles: Karte ändern, Rechnungen
  // ansehen, Plan wechseln, kündigen. Wir generieren nur den Link mit
  // return_url zurück ins Studio.
  app.post("/billing/portal", async (req, reply) => {
    const s = req.requireOwner();
    if (!req.tenantId) {
      return reply.status(400).send({ error: "no_tenant" });
    }
    if (!isStripeEnabled()) {
      return reply.status(503).send({ error: "billing_disabled" });
    }

    const tenant = await prisma.tenant.findUnique({
      where: { id: req.tenantId },
      select: { stripeCustomerId: true, customDomain: true },
    });
    if (!tenant?.stripeCustomerId) {
      return reply.status(409).send({
        error: "no_stripe_customer",
        message: "Noch keine Stripe-Verknüpfung. Bitte Plan abonnieren.",
      });
    }

    // Wohin nach dem Portal zurück? Der Aufrufer gibt den aktuellen
    // Studio-Pfad mit. Streng gegen Open-Redirect validieren: nur
    // relative /studio-Pfade erlaubt, sonst Fallback /studio/billing.
    const rawReturn = (req.body as { returnPath?: unknown } | undefined)
      ?.returnPath;
    const returnPath =
      typeof rawReturn === "string" &&
      /^\/studio(\/[A-Za-z0-9\-_/]*)?$/.test(rawReturn)
        ? rawReturn
        : "/studio/billing";

    const stripe = getStripe();
    const returnBase = tenantReturnOrigin(req, tenant.customDomain);
    // Suspended, read-only or with a missing payment: a portal without plan
    // changes, or none at all.
    const subscription = await prisma.billingSubscription.findUnique({
      where: { tenantId: req.tenantId },
      select: { readOnlySince: true, status: true, stripeSubscriptionId: true },
    });
    let configuration: string | null = null;
    if (
      s.billingOnly ||
      subscription?.readOnlySince ||
      isPaymentMissing(subscription?.status) ||
      // The portal covers all subscriptions of the customer, and the webhook
      // can be late.
      (await hasMissingPayment(
        req.tenantId,
        tenant.stripeCustomerId,
        subscription?.stripeSubscriptionId ?? null
      ))
    ) {
      configuration = await portalWithoutPlanChange(req, reply);
      if (!configuration) return reply;
    }
    const portalSession = await stripe.billingPortal.sessions.create({
      customer: tenant.stripeCustomerId,
      ...(configuration ? { configuration } : {}),
      return_url: `${returnBase}${returnPath}`,
    });
    return { portalUrl: portalSession.url };
  });
}

// =============================================================================
// Stripe webhook
// =============================================================================

/**
 * Registered whenever Stripe is configured, with or without
 * BILLING_ENABLED: print shop payments use it on self-hosted installations
 * as well.
 */
export async function registerStripeWebhookRoute(app: FastifyInstance) {
  if (!config.STRIPE_SECRET_KEY) return;

  // -------------------------------------------------------------------------
  // POST /billing/webhook
  // -------------------------------------------------------------------------
  // Stripe schickt hier Events: subscription.created/updated/deleted,
  // invoice.paid, invoice.payment_failed, checkout.session.completed; from
  // the second endpoint (connected accounts) payment_intent.succeeded,
  // payment_intent.payment_failed and account.updated.
  //
  // Verarbeitung:
  //   1. Signatur prüfen (constructEvent mit raw body)
  //   2. Dedup-Check via stripe_webhook_events.stripeEventId (unique)
  //   3. Event in DB persisten mit status='received'
  //   4. Job in Redis-Stream legen (stripe-Worker arbeitet asynchron)
  //   5. Sofort 200 OK an Stripe (Webhook-Health bleibt grün)
  //
  // Wichtig: KEINE business-logic hier inline. Wenn diese Route lange
  // braucht oder failed, geht Stripe in den Retry-Backoff und unsere
  // Webhook-Delivery-Reputation sinkt. Alles aufwendige macht der Worker.
  app.post("/billing/webhook", async (req, reply) => {
    const secrets = [
      config.STRIPE_WEBHOOK_SECRET,
      config.STRIPE_CONNECT_WEBHOOK_SECRET,
    ].filter((s): s is string => !!s);
    if (secrets.length === 0) {
      app.log.error("billing.webhook.no_secret_configured");
      return reply.status(503).send({ error: "webhook_secret_missing" });
    }

    // Stripe braucht raw Body für die Signatur-Validierung. Fastify
    // hat den schon JSON-geparst (default), aber wir registrieren
    // eine eigene RawBody-Variante via app.addContentTypeParser
    // (siehe server.ts setup). Hier prüfen wir dass rawBody da ist.
    const sig = req.headers["stripe-signature"];
    const rawBody = (req as { rawBody?: Buffer | string }).rawBody;
    if (!sig || typeof sig !== "string" || !rawBody) {
      app.log.warn(
        { hasSig: !!sig, hasBody: !!rawBody },
        "billing.webhook.invalid_signature_or_body"
      );
      return reply.status(400).send({ error: "bad_request" });
    }

    // Either endpoint may have sent it. Which handlers an event reaches is
    // decided by its signed `account` field in the worker, not by the secret.
    let event: Stripe.Event | null = null;
    let lastError: unknown;
    for (const secret of secrets) {
      try {
        event = getStripe().webhooks.constructEvent(rawBody, sig, secret);
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!event) {
      app.log.warn(
        { err: lastError instanceof Error ? lastError.message : String(lastError) },
        "billing.webhook.signature_verification_failed"
      );
      return reply.status(400).send({ error: "invalid_signature" });
    }

    // Dedup via unique-Constraint auf stripeEventId. Bei Doppel-
    // Receive (Stripe sendet manche Events zweimal) wirft das
    // INSERT, wir fangen und antworten mit 200 OK — der erste
    // Receive hat den Event schon enqueued.
    try {
      await prisma.stripeWebhookEvent.create({
        data: {
          stripeEventId: event.id,
          type: event.type,
          payload: event as unknown as Prisma.InputJsonValue,
          status: "received",
        },
      });
    } catch (err) {
      // Prisma P2002 = unique violation
      if (
        err &&
        typeof err === "object" &&
        "code" in err &&
        err.code === "P2002"
      ) {
        app.log.info(
          { eventId: event.id, type: event.type },
          "billing.webhook.duplicate_received"
        );
        return reply.status(200).send({ duplicate: true });
      }
      throw err;
    }

    // Job in Redis-Stream legen. Stripe-Worker arbeitet das ab.
    // Wenn enqueue scheitert (Redis weg), bleibt der DB-Row mit
    // status='received' stehen; the worker's retry sweep
    // (tasks.billing.retry_stripe_events) picks it up.
    try {
      await enqueue(Queues.STRIPE_WEBHOOK, {
        type: "stripe_webhook",
        eventId: event.id,
      });
    } catch (err) {
      app.log.error(
        { err, eventId: event.id },
        "billing.webhook.enqueue_failed"
      );
      // Trotzdem 200 zurückgeben — Stripe würde sonst retryen, was
      // den DB-Row nur dupliziert (nein, der unique-key fängt das,
      // aber unnötiger Traffic). The retry sweep sends the job again.
    }

    return reply.status(200).send({ received: true });
  });
}

// =============================================================================
// Marketing-Opt-out
// =============================================================================

/**
 * PATCH /billing/marketing-emails
 * Studio-Owner schaltet seine Marketing-Mails ein/aus.
 * Auth: normaler Studio-Session.
 */
export async function registerMarketingOptOutRoutes(
  app: FastifyInstance
) {
  app.patch(
    "/billing/marketing-emails",
    async (req, reply) => {
      const s = req.requireOwner();
      void s;
      if (!req.tenantId)
        return reply.status(400).send({ error: "no_tenant" });
      if (!config.BILLING_ENABLED)
        return reply.status(404).send({ error: "billing_disabled" });

      const body = z
        .object({ enabled: z.boolean() })
        .safeParse(req.body);
      if (!body.success)
        return reply.status(400).send({ error: "invalid_body" });

      await prisma.billingSubscription.updateMany({
        where: { tenantId: req.tenantId },
        data: { marketingEmailsEnabled: body.data.enabled },
      });
      return { ok: true, marketingEmailsEnabled: body.data.enabled };
    }
  );
}
