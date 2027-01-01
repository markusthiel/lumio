/**
 * Lumio API — Super-Admin Tenant Management
 *
 * Routes zum Verwalten von Tenants und ihren Owner-Accounts. Alle
 * brauchen einen eingeloggten Super-Admin (request.requireSuperAdmin).
 *
 *   GET    /super/tenants                — Liste aller Tenants
 *   POST   /super/tenants                — Tenant + Owner anlegen (mit Setup-Mail)
 *   GET    /super/tenants/:id            — Detail (inkl. Owner-Liste + Counts)
 *   PATCH  /super/tenants/:id            — Name / Custom-Domain ändern
 *   POST   /super/tenants/:id/suspend    — Status active → suspended
 *   POST   /super/tenants/:id/unsuspend  — Status suspended → active
 *   POST   /super/tenants/:id/schedule-archive  — Archive im Voraus planen
 *                                                 (Mail an Owner + Studio-Banner)
 *   DELETE /super/tenants/:id/schedule-archive  — Plan zurückziehen
 *   POST   /super/tenants/:id/archive    — Status → archived + Stripe-Cancel
 *                                          (setzt archivedAt für Karenz)
 *   DELETE /super/tenants/:id            — Hard-Delete (nach 30 Tage Karenz)
 *                                          + Worker-Cleanup für S3
 *   POST   /super/tenants/:id/owners     — weiteren Owner hinzufügen (Setup-Mail)
 *
 *   GET    /super/stats                  — globale Übersicht (Anzahl Tenants/Gallerys/Files)
 *
 * Was bewusst NICHT hier ist:
 *   - Cross-Tenant-Suche / -Lesen von Galerien-Inhalten. Super-Admin
 *     soll nicht in fremden Kunden-Galerien rumschauen können —
 *     darüber gibt es kein Endpoint. Wenn nötig: per CLI mit
 *     Begründung im Audit, nicht per UI-Klick.
 *   - Passwort-Reset eines Owners — wenn der Owner-Login klemmt,
 *     legt der Super-Admin einen neuen Setup-Token an (separater
 *     Endpoint später; aktuell: Owner muss "Passwort vergessen" über
 *     den normalen Flow nutzen, sobald der gebaut ist).
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { prisma } from "../db.js";
import { contentDisposition } from "../lib/filename.js";
import { lockTenant, removesLastOwner } from "../lib/last-owner.js";
import { Prisma } from "@prisma/client";
import { PLANS, type PlanSlug } from "../services/plans.js";
import { DPA_VERSION } from "../services/dpa.js";
import { config } from "../config.js";
import { PLATFORM_SUBDOMAINS } from "../lib/reserved-host.js";
import {
  customDomainChange,
  findCustomDomainOwner,
  slugHostTaken,
  tenantUniqueConflict,
  validateNewCustomDomain,
} from "../lib/custom-domain.js";
import { hashPassword, createSession } from "../services/auth.js";
import {
  createSetupToken,
  createSetupTokenIf,
  lockUser,
  buildSetupUrl,
  buildResetUrl,
  revokeOpenTokens,
} from "../services/setupToken.js";
import { logEvent } from "../services/audit.js";
import { actorNames } from "../services/audit-actors.js";
import {
  sendMail,
  tmplOwnerSetup,
  tmplPasswordReset,
  tmplPreArchiveNotice,
  tmplExportReady,
} from "../services/mail.js";
import { renderAdminMessageHtml } from "../services/broadcast.js";
import { cancelSubscriptionImmediately, extendTrial, deleteStripeCustomer } from "../services/stripe-service.js";
import { enqueue, Queues } from "../services/queue.js";
import { startProcessing } from "../services/upload-finalize.js";
import { enqueueTenantStorageCleanup } from "../services/storage-cleanup.js";
import { NO_BILLING_SUSPENSION, plannedPurgeDate } from "../services/suspension-purge.js";
import { createExport, createRecoveryExport } from "../services/export-service.js";
import { presignGet } from "../services/storage.js";
import { cancelDeletion, NO_OPEN_REFUND } from "../services/tenant-deletion.js";
import { liftBillingRestrictions, restartReadOnlyPhase } from "../services/billing-archive.js";
import { computeCurrentMrr, listRecentSnapshots } from "../services/mrr.js";
import { FEATURE_FLAG_DEFS, setFeatureFlag } from "../services/feature-flags.js";
import {
  listPrintProviders,
  getPrintProvider,
} from "../services/print/providers.js";
import {
  checkSystemHealth,
  checkForUpdate,
  checkBackups,
} from "../services/system-health.js";
import { logger } from "../logger.js";
import { userMailLocale, normalizeLocale} from "../services/mail-i18n.js";
import {
  KEY_MAIL_FOOTER_TEXT,
  KEY_MAIL_FOOTER_URL,
  readMailFooterSettings,
  setInstanceSetting,
} from "../services/instance-settings.js";

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** Liefert Montag 00:00 UTC der ISO-Woche, in der das Datum liegt. */
function startOfIsoWeek(d: Date): Date {
  const day = d.getUTCDay() || 7; // Sun(0) → 7
  const monday = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
  );
  monday.setUTCDate(monday.getUTCDate() - (day - 1));
  return monday;
}

// Reservierte Subdomains die kein Tenant als Slug nutzen darf: die
// Plattform-Subdomains aus lib/reserved-host (auch vom Tenant-Resolver
// genutzt). MUSS synchron bleiben mit dem Frontend app/page.tsx
// (Apex-Erkennung).
const RESERVED_SLUGS = new Set(PLATFORM_SUBDOMAINS);

const slugSchema = z
  .string()
  .min(2)
  .max(40)
  .regex(SLUG_RE, "slug must be lowercase letters, digits, hyphens")
  .refine(
    (s) => !RESERVED_SLUGS.has(s),
    (s) => ({
      message: `slug "${s}" is reserved (used for system hosts like studio.<domain>)`,
    })
  );

const createTenantSchema = z.object({
  slug: slugSchema,
  name: z.string().min(1).max(120),
  // Oeffentlicher Anzeigename (optional). Wenn weggelassen oder leer,
  // wird auf 'name' zurueckgegriffen. Super-Admin kann den Wert beim
  // Anlegen setzen; spaeter pflegt der Owner ihn selbst im Studio.
  displayName: z
    .string()
    .max(120)
    .nullable()
    .optional()
    .transform((v) => (v && v.trim() ? v.trim() : null)),
  // Taken raw; checked in the route (lib/custom-domain.ts).
  customDomain: z.string().max(253).nullable().optional(),
  ownerEmail: z.string().email().max(200),
  ownerName: z.string().min(1).max(120),
  // Optional: dem neuen Tenant direkt einen Plan zuweisen (Partner/Goodwill).
  // Ohne 'plan' bleibt der Tenant ohne Subscription und fällt — wie bisher —
  // auf Trial-Limits zurück. Eine so zugewiesene Subscription ist immer ein
  // Gratis-Abo (comped, ohne Stripe/Karte). Zahlende Kunden gehen den
  // Stripe-Self-Service.
  plan: z.enum(["start", "solo", "studio", "pro"]).optional(),
  storageAddonGib: z.number().int().min(0).max(100000).optional(),
});

const updateTenantSchema = z.object({
  slug: slugSchema.optional(),
  name: z.string().min(1).max(120).optional(),
  displayName: z
    .string()
    .max(120)
    .nullable()
    .optional()
    .transform((v) => {
      if (v === undefined) return undefined; // nicht geaendert
      if (v === null) return null; // explizit geloescht
      const trimmed = v.trim();
      return trimmed ? trimmed : null;
    }),
  // Taken raw; only a real change is checked (lib/custom-domain.ts), so a
  // legacy value never blocks saving the other fields of the form.
  customDomain: z.string().max(253).nullable().optional(),
});

const addOwnerSchema = z.object({
  email: z.string().email().max(200),
  name: z.string().min(1).max(120),
});

/** A studio is not deleted by hand while its owner is still owed a refund:
 *  nobody would make it afterwards. */
const REFUND_PENDING = {
  error: "deletion_refund_pending",
  message:
    "Die Erstattung für dieses Studio ist noch nicht abgeschlossen. Lumio versucht es weiter; danach kann es gelöscht werden.",
};

/** Asked again after the calls to Stripe, which take a while. */
const hasOpenRefund = async (id: string) =>
  (await prisma.tenant.count({ where: { id, deletionRefundState: "pending" } })) > 0;

export async function registerSuperTenantRoutes(app: FastifyInstance) {
  // Gate: alle Routes hier brauchen einen Super-Admin.
  app.addHook("preHandler", async (req) => {
    req.requireSuperAdmin();
  });

  // -------------------------------------------------------------------------
  // GET /super/tenants
  // -------------------------------------------------------------------------
  app.get("/super/tenants", async () => {
    const tenants = await prisma.tenant.findMany({
      orderBy: [{ status: "asc" }, { createdAt: "desc" }],
      select: {
        id: true,
        slug: true,
        name: true,
        displayName: true,
        status: true,
        customDomain: true,
        createdAt: true,
        subscription: { select: { readOnlySince: true } },
        _count: {
          select: { users: true, galleries: true },
        },
      },
    });
    return {
      tenants: tenants.map((t) => ({
        id: t.id,
        slug: t.slug,
        name: t.name,
        displayName: t.displayName,
        status: t.status,
        readOnly: t.subscription?.readOnlySince != null,
        customDomain: t.customDomain,
        createdAt: t.createdAt,
        userCount: t._count.users,
        galleryCount: t._count.galleries,
      })),
    };
  });

  // -------------------------------------------------------------------------
  // POST /super/tenants — Tenant + initialer Owner mit Setup-Mail
  // -------------------------------------------------------------------------
  app.post("/super/tenants", async (req, reply) => {
    const sa = req.requireSuperAdmin();
    const body = createTenantSchema.parse(req.body);

    // Slug-Konflikt?
    const slugExists = await prisma.tenant.findUnique({
      where: { slug: body.slug },
      select: { id: true },
    });
    // Also taken: a slug whose <slug>.<base> is another tenant's custom
    // domain or a platform host (see slugHostTaken).
    if (slugExists || (await slugHostTaken(body.slug))) {
      return reply.status(409).send({ error: "slug_taken" });
    }
    // A super admin may give a host under the base (mueller.<base>), but
    // never a platform host or another tenant's <slug>.<base>.
    const domainChange = customDomainChange(body.customDomain, null);
    const customDomain = domainChange.changed ? domainChange.value : null;
    if (customDomain) {
      const refused = await validateNewCustomDomain(customDomain, { superAdmin: true });
      if (refused) return reply.status(refused.status).send(refused.body);
    }

    // Owner-E-Mail darf in diesem Tenant nicht existieren — aber wir
    // legen den Tenant gerade erst an, also kann es nichts geben. Wir
    // prüfen sicherheitshalber tenant-global (manche Owner haben mehrere
    // Tenants mit derselben Mail; das ist OK weil unique(tenantId,email),
    // nicht global unique).
    //
    // Transaktion: tenant + user + token gemeinsam, damit nichts halb
    // entsteht. Bei Mail-Fehler später ist der DB-State trotzdem
    // konsistent.
    // Optionaler Plan: vor der Transaktion auflösen, damit ein unbekannter
    // Slug früh als 409 zurückkommt und kein halber Tenant entsteht.
    let planId: string | null = null;
    if (body.plan) {
      const plan = await prisma.billingPlan.findUnique({
        where: { slug: body.plan },
        select: { id: true },
      });
      if (!plan) {
        return reply.status(409).send({ error: "unknown_plan" });
      }
      planId = plan.id;
    }

    let inviteToken;
    try {
      inviteToken = await prisma.$transaction(async (tx) => {
        const tenant = await tx.tenant.create({
          data: {
            slug: body.slug,
            name: body.name,
            displayName: body.displayName ?? null,
            status: "active",
            customDomain,
          },
        });

        // Optional direkt eine Gratis-Subscription (comped) anlegen, damit der
        // Partner sofort auf dem echten Plan läuft — kein Stripe, kein Trial.
        if (planId) {
          await tx.billingSubscription.create({
            data: {
              tenantId: tenant.id,
              planId,
              status: "active",
              billingInterval: "monthly",
              comped: true,
              storageAddonGib: body.storageAddonGib ?? 0,
            },
          });
        }

        // Owner-User mit Placeholder-Passwort. Status "invited" verhindert
        // Login bis der Setup-Token eingelöst wurde (siehe Login-Pfade in
        // routes/auth.ts: status !== "active" → 401).
        const placeholderHash = await hashPassword(
          // Lang genug + zufällig, damit selbst wenn der Hash leakt und
          // jemand brute-forced nichts Brauchbares rauskommt. Wird vom
          // Setup-Flow überschrieben.
          crypto.randomUUID() + crypto.randomUUID()
        );
        const user = await tx.user.create({
          data: {
            tenantId: tenant.id,
            email: body.ownerEmail.toLowerCase(),
            passwordHash: placeholderHash,
            name: body.ownerName,
            role: "owner",
            status: "invited",
          },
        });

        // Direkt prisma.passwordResetToken.create statt createSetupToken,
        // weil wir innerhalb der tx sind und der Service einen eigenen
        // Connection nimmt. Wir duplizieren die Token-Hash-Logik
        // hier kurz; bei Erweiterung des Setup-Flows lohnt sich ein
        // Transaction-aware Service-Layer.
        const { randomBytes, createHash } = await import("node:crypto");
        const tokenPlain = randomBytes(32).toString("base64url");
        const tokenHash = createHash("sha256").update(tokenPlain).digest("hex");
        const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000);

        await tx.passwordResetToken.create({
          data: {
            userId: user.id,
            tokenHash,
            kind: "setup",
            expiresAt,
          },
        });

        return {
          tenantId: tenant.id,
          tenantName: tenant.name,
          userId: user.id,
          userEmail: user.email,
          userName: user.name ?? user.email,
          tokenPlain,
        };
      });
    } catch (err) {
      // Two requests raced past the checks above: same answer they give.
      const conflict = tenantUniqueConflict(err);
      if (conflict) return reply.status(conflict.status).send(conflict.body);
      throw err;
    }

    // Audit
    await logEvent({
      tenantId: inviteToken.tenantId,
      actorType: "super_admin",
      actorId: sa.admin.id,
      action: "super.tenant.create",
      targetType: "tenant",
      targetId: inviteToken.tenantId,
      payload: {
        slug: body.slug,
        name: body.name,
        ownerEmail: body.ownerEmail,
        plan: body.plan ?? null,
        comped: body.plan ? true : null,
      },
      ipAddress: req.ip,
    });

    // Mail versenden (best-effort). Wenn Mail fehlschlägt, geben wir den
    // Setup-Link in der Response zurück, damit der Super-Admin ihn manuell
    // weiterleiten kann — sonst wäre der Tenant onboarding-blockiert.
    const setupUrl = buildSetupUrl(inviteToken.tokenPlain);
    let mailSent = false;
    try {
      const tpl = tmplOwnerSetup({
        displayName: inviteToken.userName,
        tenantName: inviteToken.tenantName,
        setupUrl,
        invitedBy: sa.admin.displayName,
        validHours: 72,
      });
      mailSent = await sendMail({ to: inviteToken.userEmail, ...tpl });
    } catch (err) {
      logger.warn(
        { err, userId: inviteToken.userId },
        "super.tenant.create: mail send failed — link in response only"
      );
    }

    return reply.status(201).send({
      tenant: {
        id: inviteToken.tenantId,
        slug: body.slug,
        name: body.name,
        status: "active",
        customDomain,
      },
      owner: {
        id: inviteToken.userId,
        email: inviteToken.userEmail,
        name: inviteToken.userName,
        status: "invited",
      },
      setup: {
        // Klartext-Link in der Response, falls Mail nicht funktioniert
        // hat — Super-Admin kann ihn dann selber weiterleiten. Wird
        // hier einmalig zurückgegeben, nirgends gespeichert (Hash in DB).
        url: setupUrl,
        mailSent,
        expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
      },
    });
  });

  // -------------------------------------------------------------------------
  // GET /super/tenants/:id
  // -------------------------------------------------------------------------
  app.get<{ Params: { id: string } }>(
    "/super/tenants/:id",
    async (req, reply) => {
      const tenant = await prisma.tenant.findUnique({
        where: { id: req.params.id },
        select: {
          id: true,
          slug: true,
          name: true,
          displayName: true,
          status: true,
          archivedAt: true,
          archiveScheduledAt: true,
          customDomain: true,
          createdAt: true,
          updatedAt: true,
          // Self-Service-Loeschung — fuer Karenz-Anzeige im Detail
          selfDeletionRequestedAt: true,
          selfDeletionScheduledFor: true,
          stripeCancelFailedAt: true,
          stripeCancelError: true,
          billingSuspendedAt: true,
          billingPurgeAt: true,
          billingPurgeNoticeMailedAt: true,
          // Billing — fuer Subscription-Block
          subscription: {
            select: {
              status: true,
              billingInterval: true,
              comped: true,
              stripeCustomerId: true,
              stripeSubscriptionId: true,
              currentPeriodStart: true,
              currentPeriodEnd: true,
              cancelAtPeriodEnd: true,
              trialEndsAt: true,
              storageBytesUsed: true,
              storageAddonGib: true,
              readOnlySince: true,
              purgeScheduledFor: true,
              purgeDateAnnounced: true,
              marketingEmailsEnabled: true,
              createdAt: true,
              updatedAt: true,
              plan: {
                select: {
                  slug: true,
                  name: true,
                  storageGib: true,
                  galleriesMax: true,
                  priceMonthlyCents: true,
                  priceYearlyCents: true,
                  currency: true,
                },
              },
            },
          },
          users: {
            select: {
              id: true,
              email: true,
              name: true,
              role: true,
              status: true,
              lastLoginAt: true,
              createdAt: true,
            },
            orderBy: [{ role: "asc" }, { createdAt: "asc" }],
          },
          _count: { select: { galleries: true } },
        },
      });
      if (!tenant) return reply.status(404).send({ error: "not_found" });

      // Live gezählt und wie im Limit-Check (services/usage.ts): archivierte
      // Galerien belegen keinen Platz im Plan. Die Spalte
      // BillingSubscription.galleriesCount pflegt niemand.
      const activeGalleries = await prisma.gallery.count({
        where: { tenantId: tenant.id, status: { not: "archived" } },
      });

      // Karenz berechnen wenn archiviert. Hilft dem UI ohne weitere
      // API-Calls anzuzeigen "Hard-Delete ab Tag X" oder "noch Y Tage".
      const KARENZ_DAYS = 30;
      let karenz: {
        active: boolean;
        deletableAt: Date | null;
        remainingDays: number;
      } | null = null;
      if (tenant.status === "archived" && tenant.archivedAt) {
        const deletableAt = new Date(
          tenant.archivedAt.getTime() + KARENZ_DAYS * 24 * 60 * 60 * 1000
        );
        const remainingMs = deletableAt.getTime() - Date.now();
        karenz = {
          active: remainingMs > 0,
          deletableAt,
          remainingDays: Math.max(
            0,
            Math.ceil(remainingMs / (24 * 60 * 60 * 1000))
          ),
        };
      }

      // BigInt aus Prisma kann nicht direkt JSON-serialisiert werden,
      // wir konvertieren zu number (sicher bis 9 PiB, mehr als wir
      // jemals als Storage-Wert sehen werden).
      const sub = tenant.subscription;
      const subscription = sub
        ? {
            status: sub.status,
            billingInterval: sub.billingInterval,
            comped: sub.comped,
            stripeCustomerId: sub.stripeCustomerId,
            stripeSubscriptionId: sub.stripeSubscriptionId,
            currentPeriodStart: sub.currentPeriodStart,
            currentPeriodEnd: sub.currentPeriodEnd,
            cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
            trialEndsAt: sub.trialEndsAt,
            storageBytesUsed: Number(sub.storageBytesUsed),
            storageAddonGib: sub.storageAddonGib,
            galleriesCount: activeGalleries,
            readOnlySince: sub.readOnlySince,
            marketingEmailsEnabled: sub.marketingEmailsEnabled,
            createdAt: sub.createdAt,
            updatedAt: sub.updatedAt,
            plan: {
              slug: sub.plan.slug,
              name: sub.plan.name,
              storageGib: sub.plan.storageGib,
              galleriesMax: sub.plan.galleriesMax,
              priceMonthlyCents: sub.plan.priceMonthlyCents,
              priceYearlyCents: sub.plan.priceYearlyCents,
              currency: sub.plan.currency,
            },
          }
        : null;

      return {
        tenant: {
          id: tenant.id,
          slug: tenant.slug,
          name: tenant.name,
          displayName: tenant.displayName,
          status: tenant.status,
          archivedAt: tenant.archivedAt,
          archiveScheduledAt: tenant.archiveScheduledAt,
          selfDeletionRequestedAt: tenant.selfDeletionRequestedAt,
          selfDeletionScheduledFor: tenant.selfDeletionScheduledFor,
          stripeCancelFailedAt: tenant.stripeCancelFailedAt,
          stripeCancelError: tenant.stripeCancelError,
          karenz,
          billingPurgeAt: plannedPurgeDate(tenant, sub),
          customDomain: tenant.customDomain,
          createdAt: tenant.createdAt,
          updatedAt: tenant.updatedAt,
          galleryCount: tenant._count.galleries,
          users: tenant.users,
          subscription,
        },
      };
    }
  );

  // -------------------------------------------------------------------------
  // PATCH /super/tenants/:id — Slug / Name / Custom-Domain
  // -------------------------------------------------------------------------
  app.patch<{ Params: { id: string } }>(
    "/super/tenants/:id",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const body = updateTenantSchema.parse(req.body);

      const existing = await prisma.tenant.findUnique({
        where: { id: req.params.id },
      });
      if (!existing) return reply.status(404).send({ error: "not_found" });

      // Slug-Konflikt prüfen — wenn geändert wird, muss er anderswo
      // nicht existieren. Slug ist Teil der Subdomain-URL, also Vorsicht:
      // alte Bookmarks brechen. UI macht eine deutliche Warnung. Backend
      // selbst gibt nur 409 bei Konflikt zurück; keine weiteren Schranken.
      if (
        body.slug !== undefined &&
        body.slug !== existing.slug
      ) {
        const taken = await prisma.tenant.findFirst({
          where: { slug: body.slug, id: { not: existing.id } },
          select: { id: true },
        });
        if (taken || (await slugHostTaken(body.slug, existing.id))) {
          return reply.status(409).send({ error: "slug_taken" });
        }
      }

      // Custom domain: only a real change (ignoring case) is checked and
      // written, so a legacy value never blocks saving the other fields.
      let domainChange = customDomainChange(body.customDomain, existing.customDomain);
      if (domainChange.changed && domainChange.normalizeOnly) {
        // Same host, legacy spelling: store it normalised unless another
        // tenant holds that form (then keep the row as it is).
        if (await findCustomDomainOwner(domainChange.value!, existing.id)) {
          domainChange = { changed: false };
        }
      } else if (domainChange.changed && domainChange.value) {
        const refused = await validateNewCustomDomain(domainChange.value, {
          tenantId: existing.id,
          superAdmin: true,
        });
        if (refused) return reply.status(refused.status).send(refused.body);
      }

      let updated;
      try {
        updated = await prisma.tenant.update({
          where: { id: existing.id },
          data: {
            ...(body.slug !== undefined ? { slug: body.slug } : {}),
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.displayName !== undefined
              ? { displayName: body.displayName }
              : {}),
            ...(domainChange.changed ? { customDomain: domainChange.value } : {}),
          },
        });
      } catch (err) {
        const conflict = tenantUniqueConflict(err);
        if (conflict) return reply.status(conflict.status).send(conflict.body);
        throw err;
      }

      await logEvent({
        tenantId: updated.id,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.tenant.update",
        targetType: "tenant",
        targetId: updated.id,
        payload: {
          slug: body.slug,
          previousSlug: body.slug !== undefined ? existing.slug : undefined,
          name: body.name,
          displayName: body.displayName,
          customDomain: domainChange.changed ? domainChange.value : undefined,
        },
        ipAddress: req.ip,
      });

      return { tenant: updated };
    }
  );

  // -------------------------------------------------------------------------
  // POST /super/tenants/:id/suspend
  // -------------------------------------------------------------------------
  app.post<{ Params: { id: string } }>(
    "/super/tenants/:id/suspend",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const t = await prisma.tenant.findUnique({
        where: { id: req.params.id },
      });
      if (!t) return reply.status(404).send({ error: "not_found" });
      if (t.status === "archived") {
        return reply
          .status(409)
          .send({ error: "tenant_archived", message: "Archived tenants cannot be suspended" });
      }
      const updated = await prisma.tenant.update({
        where: { id: t.id },
        // By hand, also if billing had suspended it before: a payment no
        // longer lifts it.
        data: { status: "suspended", ...NO_BILLING_SUSPENSION },
      });
      await logEvent({
        tenantId: t.id,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.tenant.suspend",
        targetType: "tenant",
        targetId: t.id,
        ipAddress: req.ip,
      });
      return { tenant: updated };
    }
  );

  // -------------------------------------------------------------------------
  // POST /super/tenants/:id/unsuspend
  // -------------------------------------------------------------------------
  app.post<{ Params: { id: string } }>(
    "/super/tenants/:id/unsuspend",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const t = await prisma.tenant.findUnique({
        where: { id: req.params.id },
      });
      if (!t) return reply.status(404).send({ error: "not_found" });
      if (t.status === "archived") {
        return reply
          .status(409)
          .send({ error: "tenant_archived", message: "Archived tenants cannot be reactivated via UI" });
      }
      // Without a paid plan the studio stays read-only. With the old date it
      // would be suspended again within minutes, before the owner could sign
      // in and pick a plan.
      await restartReadOnlyPhase(t.id);
      const updated = await prisma.tenant.update({
        where: { id: t.id },
        data: { status: "active", ...NO_BILLING_SUSPENSION },
      });
      await logEvent({
        tenantId: t.id,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.tenant.unsuspend",
        targetType: "tenant",
        targetId: t.id,
        ipAddress: req.ip,
      });
      return { tenant: updated };
    }
  );

  // -------------------------------------------------------------------------
  // POST /super/tenants/:id/schedule-archive — Archivierung vorab planen
  // -------------------------------------------------------------------------
  // Setzt archiveScheduledAt + verschickt Initial-Mail an alle Owner.
  // Default: heute + 30 Tage. Body kann ein scheduledAt (ISO-Date)
  // mitliefern. Studio-Frontend zeigt ab dem Setzen einen Countdown-
  // Banner. Beim Erreichen des Stichtags benachrichtigt der Sweeper
  // den Super-Admin (Mail + Audit), archiviert aber NICHT automatisch.
  //
  // Wird der Endpoint nochmal aufgerufen während bereits ein Datum
  // gesetzt ist (z.B. neues Datum), werden die Mail-Tracking-Felder
  // zurückgesetzt, damit die Reminder-Mail erneut greift.
  const scheduleArchiveBody = z.object({
    scheduledAt: z.string().datetime().optional(),
  });
  app.post<{ Params: { id: string } }>(
    "/super/tenants/:id/schedule-archive",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const body = scheduleArchiveBody.parse(req.body ?? {});

      const t = await prisma.tenant.findUnique({
        where: { id: req.params.id },
        include: {
          users: {
            where: { role: "owner", status: "active" },
            select: { id: true, email: true, name: true, locale: true },
          },
        },
      });
      if (!t) return reply.status(404).send({ error: "not_found" });

      if (t.status !== "active") {
        return reply.status(409).send({
          error: "not_active",
          message:
            "Nur aktive Tenants können vor-archiviert werden. Suspended/archived Tenants brauchen das nicht.",
        });
      }

      const scheduledAt = body.scheduledAt
        ? new Date(body.scheduledAt)
        : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

      if (scheduledAt.getTime() <= Date.now()) {
        return reply.status(400).send({
          error: "scheduled_in_past",
          message:
            "Der Stichtag muss in der Zukunft liegen. Wenn du sofort archivieren willst, nutze /archive direkt.",
        });
      }

      const updated = await prisma.tenant.update({
        where: { id: t.id },
        data: {
          archiveScheduledAt: scheduledAt,
          // Reset der Mail-Tracking-Felder bei jedem Schedule-Aufruf,
          // damit der Sweeper bei einem Datums-Wechsel die Reminder
          // erneut schickt.
          archiveNoticeMailedAt: null,
          archiveReminderMailedAt: null,
        },
      });

      // Initial-Mail an alle aktiven Owner. Best-Effort: wenn SMTP
      // klemmt, archiveScheduledAt bleibt trotzdem gesetzt, Studio-
      // Banner funktioniert. Der Sweeper wuerde dann nochmal versuchen
      // — aber nur fuer den 7-Tage-Reminder, nicht fuer die Initial-
      // Mail. Wir loggen also Mail-Failures hier explizit.
      let mailsSent = 0;
      for (const owner of t.users) {
        try {
          const sent = await sendMail({
            to: owner.email,
            ...tmplPreArchiveNotice({
              locale: normalizeLocale(owner.locale),
              displayName: owner.name,
              recipientEmail: owner.email,
              studioName: t.name,
              scheduledFor: scheduledAt,
            }),
          });
          if (sent) mailsSent++;
        } catch (err) {
          app.log.warn(
            { err, ownerId: owner.id },
            "schedule-archive mail failed"
          );
        }
      }
      // archiveNoticeMailedAt setzen, falls min. eine Mail durchging.
      // Bei kompletter Mail-Failure bleibt null — der Sweeper merkt
      // das beim naechsten Lauf nicht, aber wir wuerden's im Audit-Log
      // sehen.
      if (mailsSent > 0) {
        await prisma.tenant.update({
          where: { id: t.id },
          data: { archiveNoticeMailedAt: new Date() },
        });
      }

      await logEvent({
        tenantId: t.id,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.tenant.schedule_archive",
        targetType: "tenant",
        targetId: t.id,
        payload: {
          scheduledAt,
          ownersMailed: mailsSent,
          ownersTotal: t.users.length,
        },
        ipAddress: req.ip,
      });

      return {
        tenant: {
          id: updated.id,
          slug: updated.slug,
          name: updated.name,
          status: updated.status,
          archiveScheduledAt: updated.archiveScheduledAt,
        },
        mailsSent,
        ownersTotal: t.users.length,
      };
    }
  );

  // -------------------------------------------------------------------------
  // DELETE /super/tenants/:id/schedule-archive — Plan zurückziehen
  // -------------------------------------------------------------------------
  // Setzt archiveScheduledAt + Mail-Tracking auf null. Schickt KEINE
  // "Archivierung abgesagt"-Mail automatisch — wenn der Super-Admin
  // den Tenant informieren will, soll er das bewusst tun (separater
  // Kommunikationskanal). Wir wollen vermeiden, dass jemand das aus
  // Versehen klickt und der Tenant verwirrt wird.
  app.delete<{ Params: { id: string } }>(
    "/super/tenants/:id/schedule-archive",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const t = await prisma.tenant.findUnique({
        where: { id: req.params.id },
      });
      if (!t) return reply.status(404).send({ error: "not_found" });
      if (!t.archiveScheduledAt) {
        return reply.status(409).send({
          error: "not_scheduled",
          message: "Es ist keine Archivierung geplant.",
        });
      }
      await prisma.tenant.update({
        where: { id: t.id },
        data: {
          archiveScheduledAt: null,
          archiveNoticeMailedAt: null,
          archiveReminderMailedAt: null,
        },
      });
      await logEvent({
        tenantId: t.id,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.tenant.cancel_scheduled_archive",
        targetType: "tenant",
        targetId: t.id,
        payload: { previousScheduledAt: t.archiveScheduledAt },
        ipAddress: req.ip,
      });
      return { ok: true };
    }
  );

  // -------------------------------------------------------------------------
  // POST /super/tenants/:id/cancel-self-deletion
  // -------------------------------------------------------------------------
  // Manuell die 60-Tage-Karenzphase einer Self-Service-Loeschung beenden.
  // Use-Case: Owner ist nach Klick auf "Loeschen" raus und kommt nicht mehr
  // rein (vergessenes Passwort, Email-Probleme, was auch immer). Super-Admin
  // kann hier mit einem Klick die Loeschung stoppen — der Tenant ist danach
  // wieder voll funktionsfaehig.
  //
  // Hinweis bzgl. Stripe: die Subscription wurde beim Lösch-Request sofort
  // gekuendigt und wird hier NICHT automatisch reaktiviert. Owner muss
  // selbst im Studio-Billing eine neue Subscription starten — Mail-Hinweis
  // dazu ist im DeletionCancelled-Template enthalten.
  app.post<{ Params: { id: string } }>(
    "/super/tenants/:id/cancel-self-deletion",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const t = await prisma.tenant.findUnique({
        where: { id: req.params.id },
        select: { id: true, status: true },
      });
      if (!t) return reply.status(404).send({ error: "not_found" });
      if (t.status !== "pending_deletion") {
        return reply.status(409).send({
          error: "not_pending_deletion",
          message: "Dieser Tenant ist nicht in der Karenzphase.",
        });
      }

      const result = await cancelDeletion({
        tenantId: t.id,
        cancelledById: sa.admin.id,
        actorType: "super_admin",
        ipAddress: req.ip,
      });
      // The deletion run won the race between the check above and the
      // cancel: answer like the check does.
      if (result.status === "not_pending") {
        return reply.status(409).send({
          error: "not_pending_deletion",
          message: "Dieser Tenant ist nicht in der Karenzphase.",
        });
      }

      return { ok: true, status: result.status };
    }
  );

  app.post<{ Params: { id: string } }>(
    "/super/tenants/:id/archive",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const t = await prisma.tenant.findUnique({
        where: { id: req.params.id },
      });
      if (!t) return reply.status(404).send({ error: "not_found" });

      // Stripe-Subscription sofort kündigen. Best-Effort: wenn Stripe
      // failed, archivieren wir trotzdem (DB-State ist wichtiger). The
      // error is stored and shown, and the sweeper tries again. Bei normalem 'no_subscription' (Tenant
      // hatte nie eine) ist das ein no-op.
      let stripeResult: { canceled: boolean; reason: string } = {
        canceled: false,
        reason: "skipped",
      };
      try {
        stripeResult = await cancelSubscriptionImmediately(t.id);
        app.log.info(
          { tenantId: t.id, stripeResult },
          "tenant archive: stripe cancel"
        );
      } catch (err) {
        app.log.warn(
          { err, tenantId: t.id },
          "tenant archive: stripe cancel failed (continuing)"
        );
      }

      const updated = await prisma.tenant.update({
        where: { id: t.id },
        data: {
          status: "archived",
          // Karenz-Tracking. Wenn der Tenant bereits archiviert war
          // (z.B. Re-Archive nach DB-Manipulation), Timestamp NICHT
          // überschreiben — sonst würde die Karenz neu starten und
          // ein Super-Admin könnte unbeabsichtigt die 30 Tage
          // verlängern. Nur setzen wenn vorher null.
          archivedAt: t.archivedAt ?? new Date(),
          // Scheduled-Archive-Felder zurücksetzen (Archive wurde
          // jetzt vollzogen, der Plan ist erledigt). Sonst würde der
          // Sweeper später noch versuchen Reminder zu mailen.
          archiveScheduledAt: null,
          archiveNoticeMailedAt: null,
          archiveReminderMailedAt: null,
        },
      });
      // Alle aktiven Sessions des Tenants ungültig machen — Login-Pfad
      // weist suspended/archived ab, aber bestehende Sessions würden
      // sonst noch bis zur nächsten validateSession-Prüfung leben.
      // validateSession prüft den Tenant-Status auch, also reicht das
      // — explizites DELETE bringt aber Klarheit und früheres Aufräumen.
      await prisma.session.deleteMany({
        where: { user: { tenantId: t.id } },
      });
      await logEvent({
        tenantId: t.id,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.tenant.archive",
        targetType: "tenant",
        targetId: t.id,
        payload: { stripeCancel: stripeResult },
        ipAddress: req.ip,
      });
      return { tenant: updated };
    }
  );

  // -------------------------------------------------------------------------
  // DELETE /super/tenants/:id — Hard-Delete
  // -------------------------------------------------------------------------
  // Removes the tenant from the DB completely and triggers the S3
  // cleanup. Preconditions:
  //
  //   1. The tenant must already have status='archived' (via /archive).
  //   2. archivedAt + 30 days <= now() (GDPR-style grace period that gives
  //      the tenant time for a data export).
  //   3. The body contains confirmSlug matching Tenant.slug exactly —
  //      protection against accidental clicks in the UI.
  //
  // What happens:
  //   - The Prisma cascade removes all dependent rows (User, Gallery,
  //     File, Rendition, ..., BillingSubscription — see the schema).
  //   - The worker cleanup job removes the S3 prefix t/<tenantId>/,
  //     including old object versions, once the tenant row is gone.
  //   - The audit log stays (it does not belong to the tenant and keeps
  //     tenantId='<id>' after the delete).
  //   - Subscriptions still running in Stripe are cancelled first; if that
  //     fails, nothing is deleted.
  //   - The Stripe customer stays in Stripe (audit trail).
  //
  // What deliberately does NOT happen:
  //   - No automatic data export; the tenant can request one during the
  //     30-day grace period (separate feature).
  //   - No mail to the tenant. If one is wanted ('your data was deleted
  //     for good'), the super admin sends it outside the system.
  /** Queue removal of t/<tenantId>/; on failure answer 503 and return false. */
  async function queueTenantStorageCleanupOr503(
    tenantId: string,
    reply: import("fastify").FastifyReply
  ): Promise<boolean> {
    try {
      await enqueueTenantStorageCleanup(tenantId);
      return true;
    } catch (err) {
      app.log.error({ err, tenantId }, "cleanup_tenant enqueue failed, tenant not deleted");
      await reply.status(503).send({
        error: "storage_cleanup_unavailable",
        message:
          "Storage cleanup could not be scheduled. Nothing was deleted; please try again.",
      });
      return false;
    }
  }

  /** Cancel all Stripe subscriptions; on failure answer 502 and return null. */
  async function cancelStripeOr502(
    tenantId: string,
    reply: import("fastify").FastifyReply
  ): Promise<{ canceled: boolean; reason: string } | null> {
    try {
      return await cancelSubscriptionImmediately(tenantId);
    } catch (err) {
      app.log.error({ err, tenantId }, "stripe cancel failed, tenant not deleted");
      await reply.status(502).send({
        error: "stripe_cancel_failed",
        message:
          "The Stripe subscription could not be cancelled. Nothing was deleted; please try again.",
      });
      return null;
    }
  }

  const deleteTenantBody = z.object({
    confirmSlug: z.string(),
  });
  app.delete<{ Params: { id: string } }>(
    "/super/tenants/:id",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const body = deleteTenantBody.parse(req.body ?? {});

      const t = await prisma.tenant.findUnique({
        where: { id: req.params.id },
      });
      if (!t) return reply.status(404).send({ error: "not_found" });

      // 1. Must be archived
      if (t.status !== "archived") {
        return reply.status(409).send({
          error: "not_archived",
          message:
            "Tenant muss zuerst archiviert werden. Verwende /super/tenants/:id/archive.",
        });
      }

      if (t.deletionRefundState === "pending") {
        return reply.status(409).send(REFUND_PENDING);
      }

      // 2. Grace period of 30 days since archivedAt
      const KARENZ_DAYS = 30;
      const KARENZ_MS = KARENZ_DAYS * 24 * 60 * 60 * 1000;
      if (!t.archivedAt) {
        // Archived without archivedAt (old tenant from before the
        // migration). The grace period cannot be computed; the super admin
        // has to archive again so archivedAt gets set.
        return reply.status(409).send({
          error: "no_archive_timestamp",
          message:
            "Tenant ist archiviert, aber ohne archivedAt-Timestamp (vor Migration). Bitte nochmal /archive aufrufen, damit die Karenz starten kann.",
        });
      }
      const elapsed = Date.now() - t.archivedAt.getTime();
      if (elapsed < KARENZ_MS) {
        const remainingDays = Math.ceil((KARENZ_MS - elapsed) / (24 * 60 * 60 * 1000));
        return reply.status(409).send({
          error: "karenz_active",
          message: `Karenzfrist noch aktiv. Hard-Delete frühestens in ${remainingDays} Tagen möglich.`,
          archivedAt: t.archivedAt,
          remainingDays,
        });
      }

      // 3. Slug confirmation
      if (body.confirmSlug !== t.slug) {
        return reply.status(400).send({
          error: "slug_mismatch",
          message:
            "Slug-Bestätigung stimmt nicht. Bitte den exakten Tenant-Slug eingeben.",
        });
      }

      // Storage prefix t/<tenantId>/ first: the job needs only the id, so
      // it does not depend on rows the cascade removes. If it cannot be
      // queued, nothing is deleted and the request fails (retry later) —
      // never report a deleted tenant whose files stay in the bucket.
      if (!(await queueTenantStorageCleanupOr503(t.id, reply))) return;
      if (!(await cancelStripeOr502(t.id, reply))) return;

      if (await hasOpenRefund(t.id)) return reply.status(409).send(REFUND_PENDING);

      // DB cascade delete: removes User, Gallery, File, Rendition,
      // BillingSubscription etc. The Stripe customer stays in Stripe.
      const { count } = await prisma.tenant.deleteMany({ where: { id: t.id, ...NO_OPEN_REFUND } });
      if (count === 0) return reply.status(409).send(REFUND_PENDING);
      await logEvent({
        tenantId: null, // the studio's own log is deleted with it
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.tenant.delete",
        targetType: "tenant",
        targetId: t.id,
        payload: {
          slug: t.slug,
          name: t.name,
          archivedAt: t.archivedAt,
          karenzDays: KARENZ_DAYS,
        },
        ipAddress: req.ip,
      });

      // Once more after the cascade (best effort) for objects that
      // in-flight jobs wrote after the first cleanup ran. For large
      // tenants this can take minutes; it runs asynchronously in the
      // cleanup stream.
      await enqueueTenantStorageCleanup(t.id).catch((err) => {
        app.log.warn(
          { err, tenantId: t.id },
          "post-cascade cleanup_tenant enqueue failed"
        );
      });

      return reply.status(204).send();
    }
  );

  // -------------------------------------------------------------------------
  // POST /super/tenants/:id/purge — immediate deletion of test/trial tenants
  // -------------------------------------------------------------------------
  // Skips archive and grace period AND deletes the Stripe customer too.
  // Meant for cleaning up test/trial tenants. Guard: NOT allowed while the
  // tenant is paying (subscription active/past_due) — the regular path
  // archive → 30-day grace period → hard delete is for that, and it keeps
  // the Stripe data for accounting. Slug confirmation is required.
  app.post<{ Params: { id: string } }>(
    "/super/tenants/:id/purge",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const body = deleteTenantBody.parse(req.body ?? {});

      const t = await prisma.tenant.findUnique({
        where: { id: req.params.id },
        select: {
          id: true,
          slug: true,
          name: true,
          stripeCustomerId: true,
          deletionRefundState: true,
          subscription: { select: { status: true } },
        },
      });
      if (!t) return reply.status(404).send({ error: "not_found" });

      if (t.deletionRefundState === "pending") {
        return reply.status(409).send(REFUND_PENDING);
      }

      // Guard: never purge a running/paying subscription right away.
      const subStatus = t.subscription?.status ?? null;
      if (subStatus === "active" || subStatus === "past_due") {
        return reply.status(409).send({
          error: "tenant_is_paying",
          message:
            "Tenant hat eine aktive/offene Subscription. Sofort-Löschen ist nur für nicht-zahlende (Test-/Trial-)Tenants erlaubt. Nutze den regulären Weg: Archivieren → 30 Tage Karenz → Hard-Delete.",
          subscriptionStatus: subStatus,
        });
      }

      // Slug confirmation
      if (body.confirmSlug !== t.slug) {
        return reply.status(400).send({
          error: "slug_mismatch",
          message:
            "Slug-Bestätigung stimmt nicht. Bitte den exakten Tenant-Slug eingeben.",
        });
      }

      // Storage prefix first, before Stripe and the cascade: if it cannot
      // be queued, nothing is touched and the request fails.
      if (!(await queueTenantStorageCleanupOr503(t.id, reply))) return;
      const subCancel = await cancelStripeOr502(t.id, reply);
      if (!subCancel) return;
      if (await hasOpenRefund(t.id)) return reply.status(409).send(REFUND_PENDING);

      // DB cascade delete (User, Gallery, File, BillingSubscription, …).
      const { count } = await prisma.tenant.deleteMany({ where: { id: t.id, ...NO_OPEN_REFUND } });
      if (count === 0) return reply.status(409).send(REFUND_PENDING);
      await logEvent({
        tenantId: null, // the studio's own log is deleted with it
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.tenant.purge",
        targetType: "tenant",
        targetId: t.id,
        payload: { slug: t.slug, name: t.name, subscriptionStatus: subStatus },
        ipAddress: req.ip,
      });

      // Best effort: nothing can be charged any more at this point.
      let custDelete = { deleted: false, reason: "skipped" };
      try {
        custDelete = await deleteStripeCustomer(t.stripeCustomerId);
      } catch (err) {
        app.log.warn({ err, tenantId: t.id }, "purge: stripe customer delete failed");
      }

      // Once more after the cascade (best effort), see DELETE above.
      await enqueueTenantStorageCleanup(t.id).catch((err) => {
        app.log.warn({ err, tenantId: t.id }, "post-cascade cleanup_tenant enqueue failed");
      });

      return {
        ok: true,
        stripe: { subscription: subCancel, customer: custDelete },
      };
    }
  );
  // -------------------------------------------------------------------------
  app.post<{ Params: { id: string } }>(
    "/super/tenants/:id/owners",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const body = addOwnerSchema.parse(req.body);

      const tenant = await prisma.tenant.findUnique({
        where: { id: req.params.id },
      });
      if (!tenant) return reply.status(404).send({ error: "not_found" });
      if (tenant.status !== "active") {
        return reply
          .status(409)
          .send({ error: "tenant_inactive", message: "Cannot invite owner to inactive tenant" });
      }

      // Existiert die E-Mail in diesem Tenant schon?
      const existing = await prisma.user.findUnique({
        where: {
          tenantId_email: {
            tenantId: tenant.id,
            email: body.email.toLowerCase(),
          },
        },
      });
      if (existing) {
        return reply
          .status(409)
          .send({ error: "email_taken" });
      }

      const placeholderHash = await hashPassword(
        crypto.randomUUID() + crypto.randomUUID()
      );
      const user = await prisma.user.create({
        data: {
          tenantId: tenant.id,
          email: body.email.toLowerCase(),
          passwordHash: placeholderHash,
          name: body.name,
          role: "owner",
          status: "invited",
        },
      });

      const { token } = await createSetupToken({ userId: user.id });
      const setupUrl = buildSetupUrl(token);

      let mailSent = false;
      try {
        const tpl = tmplOwnerSetup({
          displayName: body.name,
          tenantName: tenant.name,
          setupUrl,
          invitedBy: sa.admin.displayName,
          validHours: 72,
        });
        mailSent = await sendMail({ to: body.email, ...tpl });
      } catch (err) {
        logger.warn({ err, userId: user.id }, "owner invite: mail send failed");
      }

      await logEvent({
        tenantId: tenant.id,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.owner.invite",
        targetType: "user",
        targetId: user.id,
        payload: { email: body.email, mailSent },
        ipAddress: req.ip,
      });

      return reply.status(201).send({
        owner: {
          id: user.id,
          email: user.email,
          name: user.name,
          status: user.status,
        },
        setup: { url: setupUrl, mailSent },
      });
    }
  );

  // -------------------------------------------------------------------------
  // GET /super/users — globale User-Liste über alle Tenants
  // -------------------------------------------------------------------------
  // Mit Suche (E-Mail/Name), Filtern (Rolle/Status/Tenant) und Pagination.
  // Jede Zeile trägt ihren Tenant — so sind auch gleiche E-Mails in
  // verschiedenen Tenants eindeutig zuzuordnen.
  const listUsersSchema = z.object({
    q: z.string().trim().max(200).optional(),
    role: z.enum(["owner", "admin", "member"]).optional(),
    status: z.enum(["active", "invited", "disabled"]).optional(),
    tenantId: z.string().uuid().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  });
  app.get("/super/users", async (req) => {
    req.requireSuperAdmin();
    const qp = listUsersSchema.parse(req.query);

    const where: Prisma.UserWhereInput = {};
    if (qp.role) where.role = qp.role;
    if (qp.status) where.status = qp.status;
    if (qp.tenantId) where.tenantId = qp.tenantId;
    if (qp.q) {
      where.OR = [
        // email ist citext (case-insensitive); name normal.
        { email: { contains: qp.q } },
        { name: { contains: qp.q, mode: "insensitive" } },
        // Tenant mitdurchsuchen, damit man bei vielen Tenants nicht aufs
        // Dropdown angewiesen ist.
        { tenant: { name: { contains: qp.q, mode: "insensitive" } } },
        { tenant: { displayName: { contains: qp.q, mode: "insensitive" } } },
        { tenant: { slug: { contains: qp.q, mode: "insensitive" } } },
      ];
    }

    const [total, users] = await Promise.all([
      prisma.user.count({ where }),
      prisma.user.findMany({
        where,
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          status: true,
          lastLoginAt: true,
          createdAt: true,
          tenant: {
            select: {
              id: true,
              slug: true,
              name: true,
              displayName: true,
              status: true,
            },
          },
        },
        orderBy: [{ createdAt: "desc" }],
        take: qp.limit,
        skip: qp.offset,
      }),
    ]);

    return {
      total,
      limit: qp.limit,
      offset: qp.offset,
      users: users.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role,
        status: u.status,
        lastLoginAt: u.lastLoginAt,
        createdAt: u.createdAt,
        tenant: {
          id: u.tenant.id,
          slug: u.tenant.slug,
          name: u.tenant.displayName ?? u.tenant.name,
          status: u.tenant.status,
        },
      })),
    };
  });

  // -------------------------------------------------------------------------
  // PATCH /super/users/:userId — Name / Rolle / Status ändern
  // -------------------------------------------------------------------------
  // Last-Owner-Schutz: der letzte aktive Owner eines Tenants kann nicht
  // degradiert oder deaktiviert werden — sonst sperrt sich der Tenant aus.
  const updateUserSchema = z.object({
    name: z.string().max(120).nullable().optional(),
    role: z.enum(["owner", "admin", "member"]).optional(),
    status: z.enum(["active", "disabled"]).optional(),
  });
  app.patch<{ Params: { userId: string } }>(
    "/super/users/:userId",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const body = updateUserSchema.parse(req.body);

      const target = await prisma.user.findUnique({
        where: { id: req.params.userId },
        select: { id: true, tenantId: true },
      });
      if (!target) return reply.status(404).send({ error: "not_found" });

      const data: Prisma.UserUpdateInput = {};
      if (body.name !== undefined) data.name = body.name?.trim() || null;
      if (body.role) data.role = body.role;
      if (body.status) data.status = body.status;

      // Disabling ends every session, deletes every API token and closes
      // every open mailed link of the user, in the same transaction as the
      // status change. Otherwise a token would work again as soon as the user
      // is re-enabled.
      const disabling = body.status !== undefined && body.status !== "active";
      // Check and write in one transaction under the tenant lock, see
      // lib/last-owner.ts for the order.
      const result = await prisma.$transaction(async (tx) => {
        await lockTenant(tx, target.tenantId);
        const current = await tx.user.findUnique({
          where: { id: target.id },
          select: { id: true, tenantId: true, role: true, status: true },
        });
        if (!current) return { error: "not_found" as const };
        if (await removesLastOwner(tx, current, body)) {
          return { error: "last_owner" as const };
        }

        if (disabling) {
          // User row before tokens, see lockUser(). Taken after the tenant
          // lock above, never the other way round.
          await lockUser(tx, target.id);
          await revokeOpenTokens(tx, target.id);
        }
        const updated = await tx.user.update({
          where: { id: target.id },
          data,
          select: { id: true, email: true, name: true, role: true, status: true },
        });
        if (!disabling) return { updated, revokedTokens: 0 };
        await tx.session.deleteMany({ where: { userId: target.id } });
        const { count } = await tx.apiToken.deleteMany({
          where: { userId: target.id },
        });
        return { updated, revokedTokens: count };
      });
      if (result.error === "not_found") {
        return reply.status(404).send({ error: "not_found" });
      }
      if (result.error === "last_owner") {
        return reply.status(409).send({
          error: "last_owner",
          message:
            "Letzter aktiver Owner des Tenants — kann nicht degradiert/deaktiviert werden.",
        });
      }
      const { updated, revokedTokens } = result;

      await logEvent({
        tenantId: target.tenantId,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.user.update",
        targetType: "user",
        targetId: target.id,
        payload: {
          name: body.name === undefined ? undefined : (body.name ?? null),
          role: body.role ?? undefined,
          status: body.status ?? undefined,
        },
        ipAddress: req.ip,
      });
      if (revokedTokens > 0) {
        await logEvent({
          tenantId: target.tenantId,
          actorType: "super_admin",
          actorId: sa.admin.id,
          action: "auth.token.revoke_all",
          targetType: "user",
          targetId: target.id,
          payload: { reason: "user_disabled", count: revokedTokens },
          ipAddress: req.ip,
        });
      }

      return { ok: true, user: updated };
    }
  );

  // -------------------------------------------------------------------------
  // POST /super/tenants/:id/users — neuen User für einen Tenant anlegen
  // -------------------------------------------------------------------------
  // Beliebige Rolle, Status "invited" + Setup-Mail (verallgemeinert die
  // Owner-Einladung). Super-Admin setzt kein Passwort selbst.
  const addUserSchema = z.object({
    email: z.string().email().max(200),
    name: z.string().min(1).max(120),
    role: z.enum(["owner", "admin", "member"]).default("member"),
  });
  app.post<{ Params: { id: string } }>(
    "/super/tenants/:id/users",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const body = addUserSchema.parse(req.body);

      const tenant = await prisma.tenant.findUnique({
        where: { id: req.params.id },
      });
      if (!tenant) return reply.status(404).send({ error: "not_found" });
      if (tenant.status !== "active") {
        return reply.status(409).send({
          error: "tenant_inactive",
          message: "Cannot add user to inactive tenant",
        });
      }

      const existing = await prisma.user.findUnique({
        where: {
          tenantId_email: {
            tenantId: tenant.id,
            email: body.email.toLowerCase(),
          },
        },
        select: { id: true },
      });
      if (existing) return reply.status(409).send({ error: "email_taken" });

      const placeholderHash = await hashPassword(
        crypto.randomUUID() + crypto.randomUUID()
      );
      const user = await prisma.user.create({
        data: {
          tenantId: tenant.id,
          email: body.email.toLowerCase(),
          passwordHash: placeholderHash,
          name: body.name,
          role: body.role,
          status: "invited",
        },
      });

      const { token } = await createSetupToken({ userId: user.id });
      const setupUrl = buildSetupUrl(token);

      let mailSent = false;
      try {
        const tpl = tmplOwnerSetup({
          displayName: body.name,
          tenantName: tenant.displayName ?? tenant.name,
          setupUrl,
          invitedBy: sa.admin.displayName,
          validHours: 72,
        });
        mailSent = await sendMail({ to: body.email, ...tpl });
      } catch (err) {
        logger.warn({ err, userId: user.id }, "super user create: mail failed");
      }

      await logEvent({
        tenantId: tenant.id,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.user.create",
        targetType: "user",
        targetId: user.id,
        payload: { email: body.email, role: body.role, mailSent },
        ipAddress: req.ip,
      });

      return reply.status(201).send({
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          status: user.status,
        },
        setup: { url: setupUrl, mailSent },
      });
    }
  );

  // -------------------------------------------------------------------------
  // POST /super/users/:userId/password-reset — Reset-Link für beliebigen User
  // -------------------------------------------------------------------------
  app.post<{ Params: { userId: string } }>(
    "/super/users/:userId/password-reset",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();

      const user = await prisma.user.findFirst({
        where: { id: req.params.userId, status: "active" },
        select: {
          id: true,
          email: true,
          name: true,
          tenantId: true,
          tenant: { select: { name: true, displayName: true } },
        },
      });
      if (!user) {
        return reply.status(404).send({
          error: "user_not_found",
          message: "User nicht gefunden oder nicht aktiv.",
        });
      }

      // Not if the user was disabled or got another address meanwhile.
      const setupResult = await createSetupTokenIf(
        { userId: user.id, kind: "reset" },
        (now) => now.status === "active" && now.email === user.email
      );
      if (!setupResult) {
        return reply
          .status(404)
          .send({ error: "user_not_found", message: "User nicht gefunden" });
      }
      const resetUrl = buildResetUrl(setupResult.token);

      const tpl = tmplPasswordReset({
        locale: await userMailLocale(user.id),
        displayName: user.name ?? user.email,
        tenantName: user.tenant.displayName ?? user.tenant.name,
        resetUrl,
        validHours: 24,
      });
      const mailSent = await sendMail({ to: user.email, ...tpl });

      await logEvent({
        tenantId: user.tenantId,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.user.password_reset",
        targetType: "user",
        targetId: user.id,
        payload: { email: user.email, tokenId: setupResult.tokenId, mailSent },
        ipAddress: req.ip,
      });

      return { ok: true, resetUrl, mailSent, expiresAt: setupResult.expiresAt };
    }
  );

  // -------------------------------------------------------------------------
  // POST /super/users/:userId/email — Direkt-E-Mail an einen einzelnen User
  // -------------------------------------------------------------------------
  // 1:1-Nachricht vom Super-Admin (kein Bulk, kein Abmelde-Footer). Body als
  // Markdown, wird wie bei Broadcasts gerendert.
  const userEmailBody = z.object({
    subject: z.string().min(1).max(200),
    body: z.string().min(1).max(20000),
  });
  app.post<{ Params: { userId: string } }>(
    "/super/users/:userId/email",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const body = userEmailBody.parse(req.body ?? {});

      const user = await prisma.user.findUnique({
        where: { id: req.params.userId },
        select: { id: true, email: true, name: true, tenantId: true },
      });
      if (!user) return reply.status(404).send({ error: "not_found" });

      const sent = await sendMail({
        to: user.email,
        subject: body.subject,
        text: body.body,
        html: renderAdminMessageHtml(body.body, await userMailLocale(user.id)),
      });
      if (!sent) {
        return reply.status(502).send({
          error: "email_not_sent",
          message: "The email could not be sent.",
        });
      }

      await logEvent({
        tenantId: user.tenantId,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.user.email",
        targetType: "user",
        targetId: user.id,
        payload: { email: user.email, subject: body.subject },
        ipAddress: req.ip,
      });

      return { ok: true };
    }
  );

  // -------------------------------------------------------------------------
  // POST /super/users/:userId/announcement — Ziel-Banner (User oder Tenant)
  // -------------------------------------------------------------------------
  // Erzeugt einen In-Studio-Banner, der entweder nur diesem User oder seinem
  // ganzen Tenant angezeigt wird. Auslieferung über GET /announcements/mine.
  const userAnnouncementBody = z.object({
    title: z.string().min(1).max(200),
    body: z.string().min(1).max(2000),
    severity: z.enum(["info", "warning", "critical"]).default("info"),
    dismissible: z.boolean().default(true),
    target: z.enum(["user", "tenant"]),
    activeUntilDays: z.number().int().min(1).max(365).nullable().optional(),
  });
  app.post<{ Params: { userId: string } }>(
    "/super/users/:userId/announcement",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const input = userAnnouncementBody.parse(req.body ?? {});

      const user = await prisma.user.findUnique({
        where: { id: req.params.userId },
        select: { id: true, email: true, tenantId: true },
      });
      if (!user) return reply.status(404).send({ error: "not_found" });

      const activeUntil = input.activeUntilDays
        ? new Date(Date.now() + input.activeUntilDays * 24 * 60 * 60 * 1000)
        : null;

      const row = await prisma.systemAnnouncement.create({
        data: {
          title: input.title,
          body: input.body,
          severity: input.severity,
          dismissible: input.dismissible,
          activeFrom: null,
          activeUntil,
          targetUserId: input.target === "user" ? user.id : null,
          targetTenantId: input.target === "tenant" ? user.tenantId : null,
          createdById: sa.admin.id,
          createdByEmail: sa.admin.email,
        },
      });

      await logEvent({
        tenantId: user.tenantId,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.user.announcement",
        targetType: "user",
        targetId: user.id,
        payload: { target: input.target, severity: input.severity, announcementId: row.id },
        ipAddress: req.ip,
      });

      return { ok: true, id: row.id };
    }
  );

  // -------------------------------------------------------------------------
  // GET /super/plan-catalog — Code-PLANS vs. DB-billing_plans (Drift-Check)
  // -------------------------------------------------------------------------
  // Stellt die zentrale Plan-Definition (Code) der DB-Spiegelung gegenüber
  // und markiert Abweichungen. Hätte den Storage-1000-vs-3000-Bug sofort
  // sichtbar gemacht. Read-only.
  app.get("/super/plan-catalog", async (req) => {
    req.requireSuperAdmin();
    const dbPlans = await prisma.billingPlan.findMany();
    const dbBySlug = new Map(dbPlans.map((p) => [p.slug, p]));
    const slugs = Object.keys(PLANS) as PlanSlug[];

    const plans = slugs.map((slug) => {
      const code = PLANS[slug];
      const db = dbBySlug.get(slug) ?? null;
      const drift: Array<{ field: string; code: unknown; db: unknown }> = [];
      if (db) {
        const cmp = [
          ["name", code.name, db.name],
          ["storageGib", code.storageGib, db.storageGib],
          ["priceMonthlyCents", code.priceMonthlyCents, db.priceMonthlyCents],
          ["priceYearlyCents", code.priceYearlyCents, db.priceYearlyCents],
          ["watermark", code.watermarkAllowed, db.watermarking],
        ] as const;
        for (const [field, c, d] of cmp) {
          if (c !== d) drift.push({ field, code: c, db: d });
        }
      }
      return {
        slug,
        code: {
          name: code.name,
          storageGib: code.storageGib,
          priceMonthlyCents: code.priceMonthlyCents,
          priceYearlyCents: code.priceYearlyCents,
          watermark: code.watermarkAllowed,
        },
        db: db
          ? {
              name: db.name,
              storageGib: db.storageGib,
              priceMonthlyCents: db.priceMonthlyCents,
              priceYearlyCents: db.priceYearlyCents,
              watermark: db.watermarking,
              isActive: db.isActive,
              hasStripeMonthly: !!db.stripePriceIdMonthly,
              hasStripeYearly: !!db.stripePriceIdYearly,
            }
          : null,
        drift,
        missingInDb: !db,
      };
    });

    const dbOnly = dbPlans
      .filter((p) => !(p.slug in PLANS))
      .map((p) => ({ slug: p.slug, name: p.name, isActive: p.isActive }));

    return { plans, dbOnly };
  });

  // -------------------------------------------------------------------------
  // GET /super/mail-log — E-Mail-Zustellbarkeit (sent/failed/skipped)
  // -------------------------------------------------------------------------
  app.get("/super/mail-log", async (req) => {
    req.requireSuperAdmin();
    const now = Date.now();
    const since24h = new Date(now - 24 * 60 * 60 * 1000);
    const since7d = new Date(now - 7 * 24 * 60 * 60 * 1000);

    const [recent, agg24h, agg7d] = await Promise.all([
      prisma.mailLog.findMany({
        orderBy: { createdAt: "desc" },
        take: 100,
        select: {
          id: true,
          recipient: true,
          subject: true,
          status: true,
          error: true,
          createdAt: true,
        },
      }),
      prisma.mailLog.groupBy({
        by: ["status"],
        where: { createdAt: { gte: since24h } },
        _count: true,
      }),
      prisma.mailLog.groupBy({
        by: ["status"],
        where: { createdAt: { gte: since7d } },
        _count: true,
      }),
    ]);

    const toCounts = (agg: Array<{ status: string; _count: number }>) => {
      const c = { sent: 0, failed: 0, skipped: 0 };
      for (const r of agg) {
        if (r.status === "sent") c.sent = r._count;
        else if (r.status === "failed") c.failed = r._count;
        else if (r.status === "skipped") c.skipped = r._count;
      }
      return c;
    };

    return {
      recent,
      stats: { last24h: toCounts(agg24h), last7d: toCounts(agg7d) },
    };
  });

  // -------------------------------------------------------------------------
  // GET /super/jobs — fehlgeschlagene / hängende Pipeline-Jobs
  // -------------------------------------------------------------------------
  // Aggregiert echte Async-Jobs, die fehlschlagen oder hängen können:
  // File-Processing (Thumbnails/Transcode/Auto-Tagging), ZIP-Builds,
  // Outbound-Webhooks. Read-only + gezielte Retries (File, Webhook).
  app.get("/super/jobs", async (req) => {
    req.requireSuperAdmin();
    const stuckCutoff = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const galSelect = {
      select: {
        title: true,
        tenant: { select: { name: true, displayName: true } },
      },
    } as const;

    const [
      failedFiles,
      stuckFiles,
      failedZips,
      failedWebhooks,
      failedFileCount,
      stuckFileCount,
      failedZipCount,
      failedWebhookCount,
    ] = await Promise.all([
      prisma.file.findMany({
        where: { status: "failed" },
        orderBy: { updatedAt: "desc" },
        take: 50,
        select: {
          id: true,
          originalFilename: true,
          kind: true,
          errorMessage: true,
          updatedAt: true,
          gallery: galSelect,
        },
      }),
      prisma.file.findMany({
        where: { status: "processing", updatedAt: { lt: stuckCutoff } },
        orderBy: { updatedAt: "asc" },
        take: 50,
        select: {
          id: true,
          originalFilename: true,
          kind: true,
          errorMessage: true,
          updatedAt: true,
          gallery: galSelect,
        },
      }),
      prisma.zipDownload.findMany({
        where: { status: "failed" },
        orderBy: { updatedAt: "desc" },
        take: 50,
        select: {
          id: true,
          fileCount: true,
          variant: true,
          errorMessage: true,
          updatedAt: true,
          gallery: galSelect,
        },
      }),
      prisma.webhookDelivery.findMany({
        where: { status: { in: ["failed", "dead"] } },
        orderBy: { updatedAt: "desc" },
        take: 50,
        select: {
          id: true,
          eventType: true,
          status: true,
          httpStatus: true,
          attempts: true,
          errorMessage: true,
          updatedAt: true,
          webhook: {
            select: { url: true, tenant: { select: { name: true } } },
          },
        },
      }),
      prisma.file.count({ where: { status: "failed" } }),
      prisma.file.count({
        where: { status: "processing", updatedAt: { lt: stuckCutoff } },
      }),
      prisma.zipDownload.count({ where: { status: "failed" } }),
      prisma.webhookDelivery.count({
        where: { status: { in: ["failed", "dead"] } },
      }),
    ]);

    type Gal = {
      title: string;
      tenant: { name: string; displayName: string | null };
    } | null;
    const tName = (g: Gal) => g?.tenant?.displayName ?? g?.tenant?.name ?? "—";
    const mapFile = (f: {
      id: string;
      originalFilename: string;
      kind: string;
      errorMessage: string | null;
      updatedAt: Date;
      gallery: Gal;
    }) => ({
      id: f.id,
      filename: f.originalFilename,
      kind: f.kind,
      error: f.errorMessage,
      at: f.updatedAt,
      tenant: tName(f.gallery),
      gallery: f.gallery?.title ?? "—",
    });

    return {
      counts: {
        failedFiles: failedFileCount,
        stuckFiles: stuckFileCount,
        failedZips: failedZipCount,
        failedWebhooks: failedWebhookCount,
      },
      failedFiles: failedFiles.map(mapFile),
      stuckFiles: stuckFiles.map(mapFile),
      failedZips: failedZips.map((z) => ({
        id: z.id,
        fileCount: z.fileCount,
        variant: z.variant,
        error: z.errorMessage,
        at: z.updatedAt,
        tenant: tName(z.gallery),
        gallery: z.gallery?.title ?? "—",
      })),
      failedWebhooks: failedWebhooks.map((w) => ({
        id: w.id,
        eventType: w.eventType,
        status: w.status,
        httpStatus: w.httpStatus,
        attempts: w.attempts,
        error: w.errorMessage,
        at: w.updatedAt,
        url: w.webhook?.url ?? "—",
        tenant: w.webhook?.tenant?.name ?? "—",
      })),
    };
  });

  // POST /super/jobs/file/:id/retry — File-Processing neu anstoßen
  app.post<{ Params: { id: string } }>(
    "/super/jobs/file/:id/retry",
    async (req, reply) => {
      req.requireSuperAdmin();
      const file = await prisma.file.findUnique({
        where: { id: req.params.id },
        select: {
          id: true,
          kind: true,
          galleryId: true,
          storageKey: true,
          sizeBytes: true,
          gallery: { select: { tenantId: true } },
        },
      });
      if (!file) return reply.status(404).send({ error: "not_found" });
      await prisma.file.update({
        where: { id: file.id },
        data: { status: "processing", errorMessage: null },
      });
      // Also finishes the move to the final key if that is what is missing.
      await startProcessing({ ...file, tenantId: file.gallery.tenantId });
      return { ok: true };
    }
  );

  // POST /super/jobs/webhook/:id/retry — Webhook-Auslieferung neu anstoßen
  app.post<{ Params: { id: string } }>(
    "/super/jobs/webhook/:id/retry",
    async (req, reply) => {
      req.requireSuperAdmin();
      const d = await prisma.webhookDelivery.findUnique({
        where: { id: req.params.id },
        select: { id: true },
      });
      if (!d) return reply.status(404).send({ error: "not_found" });
      await prisma.webhookDelivery.update({
        where: { id: d.id },
        data: { status: "pending", nextAttemptAt: new Date(), errorMessage: null },
      });
      await enqueue(Queues.WEBHOOK_DELIVERY, {
        type: "webhook_delivery",
        deliveryId: d.id,
      });
      return { ok: true };
    }
  );

  // -------------------------------------------------------------------------
  // GET /super/security — Abuse-/Security-Signale aus dem Audit-Log
  // -------------------------------------------------------------------------
  // Fehlgeschlagene Logins (Tenant + Super + TOTP + WebAuthn + Kundenportal) und
  // fehlgeschlagene Galerie-Entsperrungen (Brute-Force-Indikator). Read-only.
  app.get("/super/security", async (req) => {
    req.requireSuperAdmin();
    const FAILED_LOGIN = [
      "auth.login.failed",
      "auth.login.totp.failed",
      "auth.webauthn.login.failed",
      "super.login.failed",
      "super.login.totp.failed",
      // Customer portal (#100): used or expired sign-in links, links asked
      // for unknown or disabled addresses, too many links for one customer.
      "customer.login_failed",
      "customer.login_unknown",
      "customer.login_link_throttled",
    ];
    const FAILED_UNLOCK = "share.unlock.failed";
    const now = Date.now();
    const d1 = new Date(now - 24 * 60 * 60 * 1000);
    const d7 = new Date(now - 7 * 24 * 60 * 60 * 1000);

    const [
      logins24h,
      logins7d,
      unlocks24h,
      unlocks7d,
      topIpsRaw,
      recentLoginsRaw,
      recentUnlocksRaw,
    ] = await Promise.all([
      prisma.event.count({
        where: { action: { in: FAILED_LOGIN }, createdAt: { gte: d1 } },
      }),
      prisma.event.count({
        where: { action: { in: FAILED_LOGIN }, createdAt: { gte: d7 } },
      }),
      prisma.event.count({
        where: { action: FAILED_UNLOCK, createdAt: { gte: d1 } },
      }),
      prisma.event.count({
        where: { action: FAILED_UNLOCK, createdAt: { gte: d7 } },
      }),
      prisma.event.groupBy({
        by: ["ipAddress"],
        where: {
          action: { in: FAILED_LOGIN },
          createdAt: { gte: d7 },
          ipAddress: { not: null },
        },
        _count: true,
        orderBy: { _count: { ipAddress: "desc" } },
        take: 10,
      }),
      prisma.event.findMany({
        where: { action: { in: FAILED_LOGIN }, createdAt: { gte: d7 } },
        orderBy: { createdAt: "desc" },
        take: 50,
        select: {
          action: true,
          ipAddress: true,
          payload: true,
          createdAt: true,
          tenant: { select: { name: true } },
        },
      }),
      prisma.event.findMany({
        where: { action: FAILED_UNLOCK, createdAt: { gte: d7 } },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: {
          ipAddress: true,
          createdAt: true,
          tenant: { select: { name: true } },
        },
      }),
    ]);

    const recentLogins = recentLoginsRaw.map((e) => {
      const p = (e.payload ?? {}) as { email?: string; reason?: string };
      return {
        action: e.action,
        ip: e.ipAddress ?? "—",
        email: typeof p.email === "string" ? p.email : null,
        reason: typeof p.reason === "string" ? p.reason : null,
        tenant: e.tenant?.name ?? null,
        at: e.createdAt,
      };
    });

    return {
      counts: {
        failedLogins: { d1: logins24h, d7: logins7d },
        failedUnlocks: { d1: unlocks24h, d7: unlocks7d },
      },
      topIps: topIpsRaw
        .filter((r) => r.ipAddress)
        .map((r) => ({ ip: r.ipAddress as string, count: r._count })),
      recentLogins,
      recentUnlocks: recentUnlocksRaw.map((e) => ({
        ip: e.ipAddress ?? "—",
        tenant: e.tenant?.name ?? null,
        at: e.createdAt,
      })),
    };
  });

  // -------------------------------------------------------------------------
  // GET /super/compliance — DPA-/Löschstatus pro Tenant (DSGVO)
  // -------------------------------------------------------------------------
  app.get("/super/compliance", async (req) => {
    req.requireSuperAdmin();
    const tenants = await prisma.tenant.findMany({
      select: {
        id: true,
        slug: true,
        name: true,
        displayName: true,
        status: true,
        archivedAt: true,
        archiveScheduledAt: true,
        selfDeletionScheduledFor: true,
        dpaAcceptances: {
          orderBy: { acceptedAt: "desc" },
          take: 1,
          select: { version: true, acceptedAt: true, acceptedByName: true },
        },
      },
      orderBy: { createdAt: "asc" },
      take: 1000,
    });

    let dpaSigned = 0;
    let dpaOutdated = 0;
    let dpaMissing = 0;
    let deletionScheduled = 0;
    let archiveScheduled = 0;
    let archived = 0;

    const rows = tenants.map((t) => {
      const latest = t.dpaAcceptances[0] ?? null;
      const signed = !!latest;
      const outdated = signed && latest!.version !== DPA_VERSION;
      if (!signed) dpaMissing++;
      else if (outdated) dpaOutdated++;
      else dpaSigned++;
      if (t.selfDeletionScheduledFor) deletionScheduled++;
      if (t.archiveScheduledAt) archiveScheduled++;
      if (t.status === "archived") archived++;

      return {
        id: t.id,
        name: t.displayName ?? t.name,
        slug: t.slug,
        status: t.status,
        dpaSigned: signed,
        dpaVersion: latest?.version ?? null,
        dpaOutdated: outdated,
        dpaAcceptedAt: latest?.acceptedAt ?? null,
        dpaAcceptedBy: latest?.acceptedByName ?? null,
        deletionScheduledFor: t.selfDeletionScheduledFor,
        archiveScheduledAt: t.archiveScheduledAt,
        archivedAt: t.archivedAt,
      };
    });

    return {
      currentDpaVersion: DPA_VERSION,
      counts: {
        total: tenants.length,
        dpaSigned,
        dpaOutdated,
        dpaMissing,
        deletionScheduled,
        archiveScheduled,
        archived,
      },
      tenants: rows,
    };
  });

  // -------------------------------------------------------------------------
  // GET /super/stats — globale Übersicht
  // -------------------------------------------------------------------------
  app.get("/super/stats", async () => {
    // 12 Wochen Fenster fuer Signup-Trend. ISO-Wochenstart Mo 00:00 UTC
    // — pragmatisch, gut genug. Wir gruppieren in Code, weil Postgres-
    // date_trunc('week') Locale-sensitive ist und Prisma raw-SQL hier
    // ein Overkill waere.
    const TWELVE_WEEKS_MS = 12 * 7 * 24 * 60 * 60 * 1000;
    const signupHorizon = new Date(Date.now() - TWELVE_WEEKS_MS);

    const [
      tenantsByStatus,
      totalUsers,
      totalGalleries,
      totalFiles,
      pendingDeletions,
      recentTenants,
      planDistribution,
      signupTenants,
      failedPaymentSubs,
      compedCount,
      failedCancellations,
    ] = await Promise.all([
      prisma.tenant.groupBy({
        by: ["status"],
        _count: { _all: true },
      }),
      prisma.user.count(),
      prisma.gallery.count(),
      prisma.file.count(),
      prisma.tenant.findMany({
        where: { status: "pending_deletion" },
        select: {
          id: true,
          name: true,
          displayName: true,
          slug: true,
          selfDeletionRequestedAt: true,
          selfDeletionScheduledFor: true,
          users: {
            where: { role: "owner", status: "active" },
            select: { email: true, name: true },
            take: 1,
          },
        },
        orderBy: { selfDeletionScheduledFor: "asc" },
      }),
      // Letzte 10 Signups — wer ist neu auf der Plattform
      prisma.tenant.findMany({
        orderBy: { createdAt: "desc" },
        take: 10,
        select: {
          id: true,
          name: true,
          displayName: true,
          slug: true,
          status: true,
          createdAt: true,
          subscription: {
            select: {
              status: true,
              plan: { select: { slug: true, name: true } },
            },
          },
        },
      }),
      // Plan-Verteilung: groupBy auf BillingSubscription, dann
      // Plan-Namen via separater Query nachladen. Status-Filter
      // weglassen — auch trialing/canceled gehoeren in die Statistik
      // damit man sieht wie sich die Basis bewegt.
      prisma.billingSubscription.groupBy({
        by: ["planId", "status", "comped"],
        _count: { _all: true },
      }),
      // Signups der letzten 12 Wochen — fuer Sparkline
      prisma.tenant.findMany({
        where: { createdAt: { gte: signupHorizon } },
        select: { createdAt: true },
      }),
      // Zahlungsprobleme: Subscriptions in problematischen Status.
      // Wir laden das hier zentral statt separat, weil der Dashboard
      // den Block prominent zeigen soll — und ein zusaetzlicher
      // Roundtrip macht die Page nicht schneller. Nimmt active +
      // suspended-Tenants — archived/pending_deletion sind ohnehin
      // weg vom Tisch.
      prisma.billingSubscription.findMany({
        where: {
          status: {
            in: ["past_due", "unpaid", "incomplete", "incomplete_expired"],
          },
          tenant: { status: { in: ["active", "suspended"] } },
        },
        select: {
          status: true,
          updatedAt: true,
          readOnlySince: true,
          currentPeriodEnd: true,
          stripeCustomerId: true,
          tenant: {
            select: {
              id: true,
              name: true,
              displayName: true,
              slug: true,
              users: {
                where: { role: "owner", status: "active" },
                select: { email: true },
                take: 1,
              },
            },
          },
          plan: { select: { name: true } },
        },
        orderBy: { updatedAt: "asc" },
      }),
      // Anzahl kostenlos zugewiesener (comped) Abos — für die Statistik,
      // damit man Gratis-Studios (Partner/Goodwill) von zahlenden trennt.
      prisma.billingSubscription.count({ where: { comped: true } }),
      // Studios whose Stripe subscription could not be cancelled for their
      // deletion or archive: they may still be charged.
      prisma.tenant.findMany({
        where: { stripeCancelFailedAt: { not: null } },
        select: {
          id: true,
          name: true,
          displayName: true,
          stripeCancelFailedAt: true,
          stripeCancelError: true,
        },
        orderBy: { stripeCancelFailedAt: "asc" },
      }),
    ]);

    // Plan-Distribution: ueber Status-Buckets aggregieren, Plan-Name
    // aufloesen
    const planIds = Array.from(
      new Set(planDistribution.map((r) => r.planId))
    );
    const plans = planIds.length
      ? await prisma.billingPlan.findMany({
          where: { id: { in: planIds } },
          select: { id: true, slug: true, name: true },
        })
      : [];
    const planById = new Map(plans.map((p) => [p.id, p]));

    type PlanDistRow = {
      planId: string;
      planSlug: string;
      planName: string;
      total: number;
      comped: number;
      byStatus: Record<string, number>;
    };
    const planDistMap = new Map<string, PlanDistRow>();
    for (const row of planDistribution) {
      const plan = planById.get(row.planId);
      const key = row.planId;
      const existing = planDistMap.get(key) ?? {
        planId: row.planId,
        planSlug: plan?.slug ?? "unknown",
        planName: plan?.name ?? "Unknown",
        total: 0,
        comped: 0,
        byStatus: {},
      };
      existing.total += row._count._all;
      if (row.comped) existing.comped += row._count._all;
      existing.byStatus[row.status] =
        (existing.byStatus[row.status] ?? 0) + row._count._all;
      planDistMap.set(key, existing);
    }
    const planDistArr = Array.from(planDistMap.values()).sort(
      (a, b) => b.total - a.total
    );

    // Signups pro Woche: Bucketing in Code. Eine Woche = 7 Tage,
    // beginnend am Montag der jeweiligen Woche (UTC).
    const weekBuckets = new Map<string, number>();
    const now = Date.now();
    for (let i = 11; i >= 0; i--) {
      const ws = startOfIsoWeek(new Date(now - i * 7 * 24 * 60 * 60 * 1000));
      weekBuckets.set(ws.toISOString().slice(0, 10), 0);
    }
    for (const t of signupTenants) {
      const wk = startOfIsoWeek(t.createdAt).toISOString().slice(0, 10);
      if (weekBuckets.has(wk)) {
        weekBuckets.set(wk, (weekBuckets.get(wk) ?? 0) + 1);
      }
    }
    const signupsPerWeek = Array.from(weekBuckets.entries()).map(
      ([weekStart, count]) => ({ weekStart, count })
    );

    return {
      tenants: tenantsByStatus.reduce(
        (acc, row) => ({ ...acc, [row.status]: row._count._all }),
        {} as Record<string, number>
      ),
      totalUsers,
      totalGalleries,
      totalFiles,
      compedTenants: compedCount,
      pendingDeletions: pendingDeletions.map((t) => ({
        id: t.id,
        name: t.displayName ?? t.name,
        slug: t.slug,
        requestedAt: t.selfDeletionRequestedAt,
        scheduledFor: t.selfDeletionScheduledFor,
        ownerEmail: t.users[0]?.email ?? null,
        ownerName: t.users[0]?.name ?? null,
      })),
      recentSignups: recentTenants.map((t) => ({
        id: t.id,
        name: t.displayName ?? t.name,
        slug: t.slug,
        status: t.status,
        createdAt: t.createdAt,
        planName: t.subscription?.plan.name ?? null,
        planSlug: t.subscription?.plan.slug ?? null,
        subscriptionStatus: t.subscription?.status ?? null,
      })),
      planDistribution: planDistArr,
      signupsPerWeek,
      failedPayments: failedPaymentSubs.map((s) => ({
        tenantId: s.tenant.id,
        tenantName: s.tenant.displayName ?? s.tenant.name,
        tenantSlug: s.tenant.slug,
        ownerEmail: s.tenant.users[0]?.email ?? null,
        planName: s.plan.name,
        status: s.status,
        // Wann ist die Sub in den problematischen Status gerutscht?
        // updatedAt ist ein gutes Proxy (Stripe-Webhook updated bei
        // Status-Wechsel). currentPeriodEnd ist der ungefaehre
        // Grace-Period-Stichtag.
        problemSince: s.updatedAt,
        readOnlySince: s.readOnlySince,
        currentPeriodEnd: s.currentPeriodEnd,
        stripeCustomerId: s.stripeCustomerId,
      })),
      failedCancellations: failedCancellations.map((t) => ({
        tenantId: t.id,
        tenantName: t.displayName ?? t.name,
        since: t.stripeCancelFailedAt,
        error: t.stripeCancelError,
      })),
    };
  });

  // -------------------------------------------------------------------------
  // POST /super/tenants/:id/export — Datenexport für einen Tenant
  // -------------------------------------------------------------------------
  // Erstellt ein TenantExport für alle Galerien dieses Tenants. Wenn
  // der Tenant archiviert ist (Karenz), wird zusätzlich ein
  // ExportToken generiert und eine Mail an alle Owner geschickt mit
  // dem Download-Link — sodass der Tenant ohne Login an seine Daten
  // kommt (DSGVO: Recht auf Datenübertragbarkeit).
  //
  // Bei nicht-archivierten Tenants wird kein Token erzeugt — wenn
  // der Super-Admin den Export für seinen eigenen Backup-Zweck baut,
  // kann er sich die Files über /super/exports/:id mit Super-Admin-
  // Session abholen. (Diesen Endpoint bauen wir gleich auch.)
  app.post<{ Params: { id: string } }>(
    "/super/tenants/:id/export",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const t = await prisma.tenant.findUnique({
        where: { id: req.params.id },
        include: {
          users: {
            where: { role: "owner", status: "active" },
            select: { id: true, email: true, name: true, locale: true },
          },
        },
      });
      if (!t) return reply.status(404).send({ error: "not_found" });

      const isArchived = t.status === "archived";

      try {
        const result = await createExport({
          tenantId: t.id,
          source: "super_admin",
          galleryIds: null,
          triggeredBySuperAdminId: sa.admin.id,
          // Token nur bei archivierten Tenants — die haben keinen
          // funktionierenden Login mehr.
          createToken: isArchived,
        });

        // Mail an Tenant-Owner mit dem Token-Link verschicken — nur
        // bei archived Tenants (sonst kann der Owner sich einloggen
        // und im Studio auf die Export-Seite gehen).
        let mailsSent = 0;
        if (isArchived && result.token && t.users.length > 0) {
          const link = `${config.PUBLIC_URL}/e/${result.token}`;
          for (const owner of t.users) {
            try {
              const sent = await sendMail({
                to: owner.email,
                ...tmplExportReady({
                  locale: normalizeLocale(owner.locale),
                  displayName: owner.name,
                  recipientEmail: owner.email,
                  studioName: t.name,
                  downloadUrl: link,
                }),
              });
              if (sent) mailsSent++;
            } catch (err) {
              app.log.warn(
                { err, ownerId: owner.id },
                "export mail failed"
              );
            }
          }
        }

        await logEvent({
          tenantId: t.id,
          actorType: "super_admin",
          actorId: sa.admin.id,
          action: "super.tenant.export",
          targetType: "tenant_export",
          targetId: result.exportId,
          payload: {
            archived: isArchived,
            tokenIssued: !!result.token,
            itemCount: result.itemCount,
            mailsTo: isArchived ? t.users.map((u) => u.email) : [],
            mailsSent,
          },
          ipAddress: req.ip,
        });

        return reply.status(201).send({
          exportId: result.exportId,
          itemCount: result.itemCount,
          tokenIssued: !!result.token,
          mailsSent,
          ownersTotal: t.users.length,
        });
      } catch (err) {
        if (err instanceof Error && err.message === "no_galleries_to_export") {
          return reply.status(400).send({
            error: "no_galleries",
            message: "Tenant hat keine Galerien zum Exportieren.",
          });
        }
        throw err;
      }
    }
  );

  // -------------------------------------------------------------------------
  // GET /super/tenants/:id/exports — Liste der Exports
  // -------------------------------------------------------------------------
  app.get<{ Params: { id: string } }>(
    "/super/tenants/:id/exports",
    async (req, reply) => {
      req.requireSuperAdmin();
      const tenant = await prisma.tenant.findUnique({
        where: { id: req.params.id },
        select: { id: true },
      });
      if (!tenant) return reply.status(404).send({ error: "not_found" });
      const exports = await prisma.tenantExport.findMany({
        where: { tenantId: tenant.id },
        orderBy: { createdAt: "desc" },
        include: {
          _count: { select: { items: true } },
          token: { select: { token: true, expiresAt: true, accessCount: true } },
        },
      });
      return {
        exports: exports.map((e) => ({
          id: e.id,
          source: e.source,
          status: e.status,
          itemCount: e._count.items,
          expiresAt: e.expiresAt,
          createdAt: e.createdAt,
          token: e.token
            ? {
                value: e.token.token,
                expiresAt: e.token.expiresAt,
                accessCount: e.token.accessCount,
              }
            : null,
        })),
      };
    }
  );

  // -------------------------------------------------------------------------
  // POST /super/tenants/:id/recover-deleted — gelöschte Originale retten
  // -------------------------------------------------------------------------
  // Notfall-Wiederherstellung: sucht über die noncurrent S3-Versionen die
  // gelöschten Originale des Tenants und packt sie pro Galerie in ein ZIP
  // (gleiche Export-Liste wie der normale Export, source=super_admin_recovery).
  // Stellt NICHT die Galerien in der App wieder her — nur die Quelldateien.
  app.post<{ Params: { id: string } }>(
    "/super/tenants/:id/recover-deleted",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const t = await prisma.tenant.findUnique({
        where: { id: req.params.id },
        select: { id: true },
      });
      if (!t) return reply.status(404).send({ error: "not_found" });

      try {
        const result = await createRecoveryExport({
          tenantId: t.id,
          triggeredBySuperAdminId: sa.admin.id,
        });

        await logEvent({
          tenantId: t.id,
          actorType: "super_admin",
          actorId: sa.admin.id,
          action: "super.tenant.recover_deleted",
          targetType: "tenant_export",
          targetId: result.exportId,
          payload: { itemCount: result.itemCount },
          ipAddress: req.ip,
        });

        return reply.status(201).send({
          exportId: result.exportId,
          itemCount: result.itemCount,
        });
      } catch (err) {
        if (err instanceof Error && err.message === "no_deleted_originals") {
          return reply.status(400).send({
            error: "no_deleted_originals",
            message:
              "Keine wiederherstellbaren gelöschten Originale gefunden (evtl. außerhalb des 30-Tage-Fensters).",
          });
        }
        throw err;
      }
    }
  );

  // -------------------------------------------------------------------------
  // GET /super/tenants/:id/exports/:exportId — Detail mit Download-Links
  // -------------------------------------------------------------------------
  // Liefert die Galerie-ZIPs eines Exports mit presigned Download-URLs
  // (1h gültig, nur für 'ready'-Items). Damit kann der Super-Admin die
  // Originale eines Tenants abholen — z.B. wenn ein Kunde versehentlich
  // alles gelöscht hat und einen Notfall-Export braucht.
  app.get<{ Params: { id: string; exportId: string } }>(
    "/super/tenants/:id/exports/:exportId",
    async (req, reply) => {
      req.requireSuperAdmin();
      const exp = await prisma.tenantExport.findFirst({
        where: { id: req.params.exportId, tenantId: req.params.id },
        include: { items: { orderBy: { createdAt: "asc" } } },
      });
      if (!exp) return reply.status(404).send({ error: "not_found" });

      const sanitize = (name: string) =>
        name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "galerie";

      const items = await Promise.all(
        exp.items.map(async (it) => {
          let downloadUrl: string | null = null;
          if (it.status === "ready" && it.storageKey) {
            downloadUrl = await presignGet({
              key: it.storageKey,
              ttlSeconds: 3600,
              responseContentDisposition: contentDisposition("attachment", `${sanitize(it.gallerySlug)}.zip`),
            });
          }
          return {
            id: it.id,
            galleryId: it.galleryId,
            gallerySlug: it.gallerySlug,
            galleryName: it.galleryName,
            status: it.status,
            sizeBytes: it.sizeBytes ? Number(it.sizeBytes) : null,
            fileCount: it.fileCount,
            errorMessage: it.errorMessage,
            downloadUrl,
            createdAt: it.createdAt,
            updatedAt: it.updatedAt,
          };
        })
      );

      return {
        export: {
          id: exp.id,
          source: exp.source,
          status: exp.status,
          expiresAt: exp.expiresAt,
          createdAt: exp.createdAt,
          items,
        },
      };
    }
  );

  // -------------------------------------------------------------------------
  // POST /super/maintenance/run-export-cleanup
  // -------------------------------------------------------------------------
  // Manueller Trigger fuer den Sweeper. Wird normalerweise alle 6h
  // automatisch ausgelöst, aber bei Bedarf (Storage-Druck, Tests)
  // kann der Super-Admin direkt anstossen.
  app.post(
    "/super/maintenance/run-export-cleanup",
    async (req) => {
      const sa = req.requireSuperAdmin();
      await enqueue(Queues.CLEANUP, {
        type: "cleanup_expired_exports",
      });
      await logEvent({
        tenantId: null,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.maintenance.run_export_cleanup",
        targetType: "system",
        targetId: "exports",
        ipAddress: req.ip,
      });
      return { enqueued: true };
    }
  );

  // -------------------------------------------------------------------------
  // GET /super/audit-log
  // -------------------------------------------------------------------------
  // Browse-Endpunkt fuer Audit-Eintraege (Events). Cursor-basierte Pagination
  // ueber createdAt + id (id als Tie-Breaker bei identischem Zeitstempel,
  // sonst koennten Eintraege bei identischem ms-Timestamp doppelt erscheinen
  // oder uebersprungen werden).
  //
  // Filter:
  //   tenantId — auf einen Tenant einschraenken
  //   action — Prefix-Suche (z.B. "share." oder "super.")
  //   actorType — user | access | system | super_admin
  //   from, to — ISO-Datum als Zeitfenster
  //   limit — 1..100, default 25
  //   cursor — opaques Token aus voriger Antwort fuer "naechste Seite"
  //
  // Plus: count() fuer den Filter, damit das Frontend "X Eintraege gefunden"
  // anzeigen kann. Bei riesigen Mengen wird das langsam — aber bei der
  // Groessenordnung Lumio (Solo-SaaS, kleine Tenant-Anzahl) ist es noch
  // OK. Falls das mal eng wird: separater count-Endpoint mit Cache.
  const auditLogQuerySchema = z.object({
    tenantId: z.string().uuid().optional(),
    actionPrefix: z.string().max(60).optional(),
    actorType: z.enum(["user", "access", "customer", "system", "super_admin"]).optional(),
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().optional(),
  });

  app.get("/super/audit-log", async (req, reply) => {
    req.requireSuperAdmin();
    const q = auditLogQuerySchema.parse(req.query);

    // Cursor-Decoding: "<iso>:<uuid>". Wenn parse misslingt, ignorieren
    // (defensive — Frontend duerfte nie was Kaputtes schicken).
    let cursorDate: Date | null = null;
    let cursorId: string | null = null;
    if (q.cursor) {
      const idx = q.cursor.lastIndexOf(":");
      if (idx > 0) {
        const d = new Date(q.cursor.slice(0, idx));
        if (!isNaN(d.getTime())) {
          cursorDate = d;
          cursorId = q.cursor.slice(idx + 1);
        }
      }
    }

    const where: Record<string, unknown> = {};
    if (q.tenantId) where.tenantId = q.tenantId;
    if (q.actorType) where.actorType = q.actorType;
    if (q.actionPrefix) where.action = { startsWith: q.actionPrefix };
    if (q.from || q.to) {
      const cf: Record<string, Date> = {};
      if (q.from) cf.gte = new Date(q.from);
      if (q.to) cf.lte = new Date(q.to);
      where.createdAt = cf;
    }

    // Cursor: wir suchen Eintraege STRENG vor (createdAt, id) des Cursors.
    // Weil wir desc sortieren, ist "vor" das, was kleiner ist.
    if (cursorDate && cursorId) {
      where.OR = [
        { createdAt: { lt: cursorDate } },
        {
          AND: [
            { createdAt: cursorDate },
            { id: { lt: cursorId } },
          ],
        },
      ];
    }

    // limit+1 holen um zu wissen ob's eine naechste Seite gibt
    const events = await prisma.event.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: q.limit + 1,
      select: {
        id: true,
        tenantId: true,
        actorType: true,
        actorId: true,
        action: true,
        targetType: true,
        targetId: true,
        payload: true,
        ipAddress: true,
        createdAt: true,
        tenant: { select: { name: true, displayName: true, slug: true } },
      },
    });

    const hasMore = events.length > q.limit;
    const rows = hasMore ? events.slice(0, q.limit) : events;
    const last = rows[rows.length - 1];
    const nextCursor =
      hasMore && last ? `${last.createdAt.toISOString()}:${last.id}` : null;

    const names = await actorNames(rows);

    return {
      events: rows.map((e) => ({
        id: e.id,
        tenantId: e.tenantId,
        tenantName: e.tenant
          ? e.tenant.displayName ?? e.tenant.name
          : null,
        tenantSlug: e.tenant?.slug ?? null,
        actorType: e.actorType,
        actorId: e.actorId,
        actorName: (e.actorId && names.get(e.actorId)) || null,
        action: e.action,
        targetType: e.targetType,
        targetId: e.targetId,
        payload: e.payload,
        ipAddress: e.ipAddress,
        createdAt: e.createdAt,
      })),
      nextCursor,
    };
    void reply;
  });

  // -------------------------------------------------------------------------
  // GET /super/audit-log/distinct-actions
  // -------------------------------------------------------------------------
  // Liefert alle vorhandenen distinct-action-Strings — fuer das Filter-
  // Dropdown im Frontend. Cached koennten wir das spaeter, aber bei der
  // aktuellen Groesse reicht ein groupBy.
  app.get("/super/audit-log/distinct-actions", async (req) => {
    req.requireSuperAdmin();
    const grouped = await prisma.event.groupBy({
      by: ["action"],
      _count: { _all: true },
      orderBy: { _count: { action: "desc" } },
      take: 500,
    });
    return {
      actions: grouped.map((g) => ({
        action: g.action,
        count: g._count._all,
      })),
    };
  });

  // -------------------------------------------------------------------------
  // GET /super/system
  // -------------------------------------------------------------------------
  // Operations-Dashboard fuer Self-Hosting: System-Health (DB, Redis, S3,
  // Worker, Queue-Lengths, Disk), Update-Check gegen Forgejo-Releases und
  // Backup-Status (lese-only ueber BACKUP_STATUS_PATH).
  //
  // Alle drei Bereiche werden parallel ausgewertet. Wenn einer haengt
  // (z.B. Forgejo unreachable), gibt der jeweilige Block ein klares
  // 'disabled'/'unknown' zurueck — der Rest der Page funktioniert.
  app.get("/super/system", async (req) => {
    req.requireSuperAdmin();
    const [health, update, backup] = await Promise.all([
      checkSystemHealth(),
      checkForUpdate(),
      checkBackups(),
    ]);
    return { health, update, backup };
  });

  // -------------------------------------------------------------------------
  // GET /super/print-providers
  // -------------------------------------------------------------------------
  // Liste aller Code-Provider plus aktueller Super-Admin-Aktivierungs-
  // Status. Die Provider selbst kommen aus services/print/providers.ts;
  // hier joinen wir mit der DB-Tabelle SuperAdminPrintProviderConfig.
  app.get("/super/print-providers", async (req) => {
    req.requireSuperAdmin();
    const configs = await prisma.superAdminPrintProviderConfig.findMany();
    const configMap = new Map(configs.map((c) => [c.providerKey, c]));
    const providers = listPrintProviders().map((p) => {
      const c = configMap.get(p.key);
      return {
        key: p.key,
        label: p.label,
        tagline: p.tagline,
        market: p.market,
        websiteUrl: p.websiteUrl,
        apiKeyHelpUrl: p.apiKeyHelpUrl,
        stage: p.stage,
        categories: p.categories,
        // Self-Print ist implizit aktiv — der DB-Eintrag ist optional.
        enabled:
          p.key === "manual_self_print" ? true : (c?.enabled ?? false),
        adminNotes: c?.adminNotes ?? null,
        configuredAt: c?.updatedAt ?? null,
      };
    });
    return { providers };
  });

  // -------------------------------------------------------------------------
  // PUT /super/print-providers/:key
  // -------------------------------------------------------------------------
  // Super-Admin schaltet einen Provider global ein/aus. Self-Print kann
  // NICHT ausgeschaltet werden (immer verfuegbar).
  const providerToggleSchema = z.object({
    enabled: z.boolean(),
    adminNotes: z.string().max(1000).nullable().optional(),
  });
  app.put<{ Params: { key: string } }>(
    "/super/print-providers/:key",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const body = providerToggleSchema.parse(req.body);

      if (req.params.key === "manual_self_print") {
        return reply.status(400).send({
          error: "self_print_immutable",
          message:
            "Self-Print kann nicht deaktiviert werden — ist immer verfügbar.",
        });
      }
      const provider = getPrintProvider(req.params.key);
      if (!provider) {
        return reply
          .status(404)
          .send({ error: "unknown_provider" });
      }

      await prisma.superAdminPrintProviderConfig.upsert({
        where: { providerKey: req.params.key },
        update: {
          enabled: body.enabled,
          ...(body.adminNotes !== undefined
            ? { adminNotes: body.adminNotes }
            : {}),
        },
        create: {
          providerKey: req.params.key,
          enabled: body.enabled,
          adminNotes: body.adminNotes ?? null,
        },
      });

      await logEvent({
        tenantId: null,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.print_provider.toggle",
        targetType: "print_provider",
        targetId: req.params.key,
        payload: { enabled: body.enabled, stage: provider.stage },
        ipAddress: req.ip,
      });

      return { ok: true };
    }
  );

  // -------------------------------------------------------------------------
  // GET /super/feature-flags
  // -------------------------------------------------------------------------
  // Liste aller registrierten Feature-Flags (Definition aus Code).
  app.get("/super/feature-flags", async (req) => {
    req.requireSuperAdmin();
    return { flags: FEATURE_FLAG_DEFS };
  });

  // -------------------------------------------------------------------------
  // GET /super/tenants/:id/feature-flags
  // -------------------------------------------------------------------------
  // Effektive Flag-Werte fuer einen Tenant (Default + ggf. Overrides).
  // Plus Liste der existierenden Overrides damit das UI 'auf Default
  // zurueck' anbieten kann.
  app.get<{ Params: { id: string } }>(
    "/super/tenants/:id/feature-flags",
    async (req, reply) => {
      req.requireSuperAdmin();
      const t = await prisma.tenant.findUnique({
        where: { id: req.params.id },
        select: { id: true },
      });
      if (!t) return reply.status(404).send({ error: "not_found" });

      const overrides = await prisma.tenantFeatureFlag.findMany({
        where: { tenantId: t.id },
        select: {
          flagKey: true,
          enabled: true,
          setByEmail: true,
          updatedAt: true,
        },
      });
      const overrideMap = new Map(overrides.map((o) => [o.flagKey, o]));

      return {
        flags: FEATURE_FLAG_DEFS.map((def) => {
          const override = overrideMap.get(def.key);
          return {
            ...def,
            effectiveValue: override?.enabled ?? def.defaultValue,
            hasOverride: !!override,
            overrideSetBy: override?.setByEmail ?? null,
            overrideSetAt: override?.updatedAt ?? null,
          };
        }),
      };
    }
  );

  // -------------------------------------------------------------------------
  // PUT /super/tenants/:id/feature-flags/:flagKey
  // -------------------------------------------------------------------------
  const flagSetSchema = z.object({
    enabled: z.boolean(),
  });
  app.put<{ Params: { id: string; flagKey: string } }>(
    "/super/tenants/:id/feature-flags/:flagKey",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const body = flagSetSchema.parse(req.body);

      const t = await prisma.tenant.findUnique({
        where: { id: req.params.id },
        select: { id: true },
      });
      if (!t) return reply.status(404).send({ error: "not_found" });

      try {
        const result = await setFeatureFlag({
          tenantId: t.id,
          flagKey: req.params.flagKey,
          enabled: body.enabled,
          setById: sa.admin.id,
          setByEmail: sa.admin.email,
        });

        await logEvent({
          tenantId: t.id,
          actorType: "super_admin",
          actorId: sa.admin.id,
          action: "super.tenant.feature_flag_set",
          targetType: "feature_flag",
          targetId: req.params.flagKey,
          payload: {
            flagKey: req.params.flagKey,
            enabled: body.enabled,
            action: result.action,
          },
          ipAddress: req.ip,
        });

        return { ok: true, ...result };
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("unknown feature flag")) {
          return reply.status(400).send({ error: "unknown_flag" });
        }
        throw err;
      }
    }
  );

  // -------------------------------------------------------------------------
  // GET /super/mrr
  // -------------------------------------------------------------------------
  // MRR-Uebersicht: aktuelle Live-Berechnung + historische Snapshots.
  // Snapshots werden nightly vom Sweeper gepflegt. Bis die ersten paar
  // Snapshots da sind, gibt das Frontend nur den 'aktuell'-Wert sinnvoll
  // wieder; die Sparkline bleibt leer.
  app.get("/super/mrr", async (req) => {
    req.requireSuperAdmin();
    const [current, history] = await Promise.all([
      computeCurrentMrr(),
      listRecentSnapshots(90),
    ]);
    return { current, history };
  });

  // -------------------------------------------------------------------------
  // GET /super/tenants/storage
  // -------------------------------------------------------------------------
  // Liste aller Tenants mit ihrer Storage-Auslastung — fuer Capacity-
  // Planning + Up-Selling. Sortiert nach absolutem Storage-Bytes-Use
  // absteigend (groesste zuerst).
  //
  // storageBytesUsed wird vom usage.ts beim Upload + bei einem regelmaessigen
  // Background-Job aktualisiert. Wir lesen also nur den gecachten Wert,
  // kein Live-Scan. Das ist genau der richtige Tradeoff — der Wert ist
  // 'recent enough' fuer Operations.
  //
  // Anzeige im Frontend: Bytes + Plan-Limit + Add-On + Prozent. Ueber-
  // limit-Tenants sind rot.
  app.get("/super/tenants/storage", async (req) => {
    req.requireSuperAdmin();

    // Wir nehmen ALLE Tenants mit Subscription (auch ohne — fuer Self-
    // Hosting-Tests, wir wollen sehen ob da Daten liegen). Order by
    // storageBytesUsed in der Sub. Tenants ohne Sub kommen nach unten.
    const rows = await prisma.tenant.findMany({
      where: { status: { not: "archived" } },
      select: {
        id: true,
        name: true,
        displayName: true,
        slug: true,
        status: true,
        subscription: {
          select: {
            storageBytesUsed: true,
            storageAddonGib: true,
            plan: {
              select: {
                slug: true,
                name: true,
                storageGib: true,
              },
            },
          },
        },
        // Live, siehe GET /super/tenants/:id
        _count: {
          select: { galleries: { where: { status: { not: "archived" } } } },
        },
      },
    });

    const items = rows.map((t) => {
      const sub = t.subscription;
      const usedBytes = sub ? Number(sub.storageBytesUsed) : 0;
      const planGib = sub?.plan.storageGib ?? null;
      const addonGib = sub?.storageAddonGib ?? 0;
      const totalGib = planGib !== null ? planGib + addonGib : null;
      const totalBytes =
        totalGib !== null ? totalGib * 1024 ** 3 : null;
      const pct =
        totalBytes !== null && totalBytes > 0
          ? (usedBytes / totalBytes) * 100
          : null;
      return {
        id: t.id,
        name: t.displayName ?? t.name,
        slug: t.slug,
        status: t.status,
        usedBytes,
        planName: sub?.plan.name ?? null,
        planSlug: sub?.plan.slug ?? null,
        planLimitGib: planGib,
        addonGib,
        totalLimitGib: totalGib,
        usagePct: pct,
        galleriesCount: sub ? t._count.galleries : null,
      };
    });

    // Sortierung: nach Prozent-Auslastung absteigend, danach nach
    // usedBytes absteigend. So tauchen ueber-limit-Tenants ganz oben
    // auf, gefolgt von 'fast voll', und am Ende leere/Self-Hosting-
    // Tenants.
    items.sort((a, b) => {
      const ap = a.usagePct ?? -1;
      const bp = b.usagePct ?? -1;
      if (ap !== bp) return bp - ap;
      return b.usedBytes - a.usedBytes;
    });

    return { tenants: items };
  });

  // -------------------------------------------------------------------------
  // POST /super/tenants/:id/impersonate
  // -------------------------------------------------------------------------
  // Cross-Subdomain-Login: Wir koennen den Session-Cookie hier NICHT auf
  // der Tenant-Subdomain (z.B. saro.lumio-cloud.de) setzen, weil dieser
  // POST-Request gegen die Super-Admin-Domain (studio.lumio-cloud.de
  // oder Apex) geht. Browser erlauben Cookies nur fuer die aktuelle oder
  // Parent-Domain, nicht fuer Geschwister-Subdomains.
  //
  // Loesung: Wir erzeugen einen kurzlebigen (60s), einmal-verwendbaren
  // Intent-Token. Der Super-Admin wird auf die Tenant-Subdomain
  // umgeleitet (z.B. https://saro.lumio-cloud.de/auth/impersonate-complete?t=TOKEN).
  // Dort tauscht eine kleine Page den Token gegen eine echte Session
  // ein — und dort wird der Cookie auf der richtigen Domain gesetzt.
  //
  // Datenschutz: User wird per Mail benachrichtigt, sobald die Session
  // tatsaechlich gestartet ist (= beim Redeem, nicht hier).
  const impersonateSchema = z.object({
    userId: z.string().uuid(),
    reason: z.string().min(3).max(500).optional(),
  });
  app.post<{ Params: { id: string } }>(
    "/super/tenants/:id/impersonate",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const body = impersonateSchema.parse(req.body);

      const user = await prisma.user.findFirst({
        where: {
          id: body.userId,
          tenantId: req.params.id,
          status: "active",
        },
        select: {
          id: true,
          email: true,
          name: true,
          tenant: { select: { name: true, displayName: true, slug: true } },
        },
      });
      if (!user) {
        return reply
          .status(404)
          .send({ error: "user_not_found", message: "User nicht gefunden" });
      }

      // Intent-Token erstellen. Payload enthaelt nur, was der Redeem-
      // Endpoint braucht (Super-Admin-ID + Reason). Der Token selbst
      // referenziert via userId schon den zu imperson. User.
      const { token } = await createSetupToken({
        userId: user.id,
        kind: "impersonate",
        payload: {
          superAdminId: sa.admin.id,
          superAdminEmail: sa.admin.email,
          reason: body.reason ?? null,
        },
      });

      await logEvent({
        tenantId: req.params.id,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.tenant.impersonate_started",
        targetType: "user",
        targetId: user.id,
        payload: {
          userEmail: user.email,
          reason: body.reason ?? null,
        },
        ipAddress: req.ip,
      });

      // Redirect-URL bauen: wir nehmen die Apex-Domain aus PUBLIC_URL
      // und haengen den Tenant-Slug als Subdomain davor. Wenn ein
      // Tenant eine Custom-Domain hat, muesste man die hier
      // beruecksichtigen — fuers MVP gehen wir vom Standard-
      // Subdomain-Setup aus.
      const publicUrl = new URL(config.PUBLIC_URL);
      // PUBLIC_URL ist typischerweise https://studio.lumio-cloud.de —
      // wir wollen die Apex/Parent-Domain extrahieren.
      // host = "studio.lumio-cloud.de" → apex = "lumio-cloud.de"
      const hostParts = publicUrl.host.split(".");
      const apex = hostParts.length > 2 ? hostParts.slice(1).join(".") : publicUrl.host;
      const redirectUrl = `${publicUrl.protocol}//${user.tenant.slug}.${apex}/auth/impersonate-complete?t=${encodeURIComponent(token)}`;

      return {
        ok: true,
        redirectUrl,
        studioSlug: user.tenant.slug,
      };
    }
  );

  // -------------------------------------------------------------------------
  // POST /super/tenants/:id/extend-trial
  // -------------------------------------------------------------------------
  // Trial-Ende einer Subscription nach vorne verschieben. Validation:
  // extraDays muss positiv und realistisch sein (1..90).
  const extendTrialSchema = z.object({
    extraDays: z.number().int().min(1).max(90),
    reason: z.string().max(500).optional(),
  });
  app.post<{ Params: { id: string } }>(
    "/super/tenants/:id/extend-trial",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const body = extendTrialSchema.parse(req.body);

      const tenant = await prisma.tenant.findUnique({
        where: { id: req.params.id },
        select: { id: true, name: true, displayName: true },
      });
      if (!tenant) return reply.status(404).send({ error: "not_found" });

      const result = await extendTrial(tenant.id, body.extraDays);
      if (!result.ok) {
        const statusCode =
          result.reason === "no_subscription" || result.reason === "not_trialing"
            ? 409
            : 502;
        return reply.status(statusCode).send({
          error: result.reason,
          message:
            "message" in result
              ? result.message
              : result.reason === "not_trialing"
                ? "Subscription ist nicht im Trial-Status."
                : "Keine Subscription am Tenant.",
        });
      }

      await logEvent({
        tenantId: tenant.id,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.tenant.trial_extended",
        targetType: "tenant",
        targetId: tenant.id,
        payload: {
          extraDays: body.extraDays,
          newTrialEnd: result.newTrialEnd.toISOString(),
          reason: body.reason ?? null,
        },
        ipAddress: req.ip,
      });

      return {
        ok: true,
        newTrialEnd: result.newTrialEnd,
        extraDays: body.extraDays,
      };
    }
  );

  // -------------------------------------------------------------------------
  // PUT /super/tenants/:id/subscription
  // -------------------------------------------------------------------------
  // Plan manuell zuweisen oder wechseln. Use-Case: Partner-/Goodwill-Account
  // dauerhaft und kostenlos auf einen echten Plan setzen (comped=true, ohne
  // Stripe/Karte), oder bei einem manuell verwalteten Tenant Plan bzw.
  // Storage-Override anpassen. Ein so gesetztes Abo läuft als status=active
  // ohne trialEndsAt — der Sweeper rührt es nicht an, weil er nur über
  // readOnlySince eskaliert.
  //
  // Guardrail: ist die Subscription Stripe-verknüpft (zahlender Kunde),
  // wird der manuelle Wechsel mit 409 geblockt — sonst driften DB und
  // Stripe auseinander. Solche Wechsel gehören ins Stripe-Dashboard.
  const assignSubscriptionSchema = z.object({
    plan: z.enum(["start", "solo", "studio", "pro"]),
    interval: z.enum(["monthly", "yearly"]).default("monthly"),
    // Zusätzlicher Speicher in GiB on top des Plan-Speichers (Goodwill/
    // Sondervereinbarung). Weggelassen => bestehenden Wert beibehalten.
    storageAddonGib: z.number().int().min(0).max(100000).optional(),
    reason: z.string().max(500).optional(),
  });
  app.put<{ Params: { id: string } }>(
    "/super/tenants/:id/subscription",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const body = assignSubscriptionSchema.parse(req.body);

      const tenant = await prisma.tenant.findUnique({
        where: { id: req.params.id },
        select: { id: true, name: true },
      });
      if (!tenant) return reply.status(404).send({ error: "not_found" });

      const plan = await prisma.billingPlan.findUnique({
        where: { slug: body.plan },
        select: { id: true, slug: true, name: true, storageGib: true },
      });
      if (!plan) return reply.status(409).send({ error: "unknown_plan" });

      const existing = await prisma.billingSubscription.findUnique({
        where: { tenantId: tenant.id },
        select: { stripeSubscriptionId: true, storageAddonGib: true },
      });

      // Guardrail: Stripe-verknüpfte Subscription nicht manuell anfassen.
      if (existing?.stripeSubscriptionId) {
        return reply.status(409).send({
          error: "stripe_managed",
          message:
            "Tenant hat eine Stripe-Subscription. Plan-Wechsel bitte über Stripe, nicht manuell.",
        });
      }

      const addonGib = body.storageAddonGib ?? existing?.storageAddonGib ?? 0;

      // Felder, die ein manuell verwaltetes Abo definieren: aktiv, kein
      // Trial-Ablauf, keine Read-only-/Cancel-Eskalation. Stripe-IDs werden
      // bewusst nicht gesetzt (bleiben null).
      const data = {
        planId: plan.id,
        status: "active",
        billingInterval: body.interval,
        comped: true,
        trialEndsAt: null,
        readOnlySince: null,
        cancelAtPeriodEnd: false,
        storageAddonGib: addonGib,
      };

      await prisma.billingSubscription.upsert({
        where: { tenantId: tenant.id },
        create: { tenantId: tenant.id, ...data },
        update: data,
      });

      // Undo what billing did while the studio had no plan: suspension,
      // archived galleries, archive. A manual suspension stays.
      await liftBillingRestrictions(tenant.id);

      await logEvent({
        tenantId: tenant.id,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.tenant.subscription_assigned",
        targetType: "tenant",
        targetId: tenant.id,
        payload: {
          plan: plan.slug,
          interval: body.interval,
          comped: true,
          storageAddonGib: addonGib,
          reason: body.reason ?? null,
        },
        ipAddress: req.ip,
      });

      return {
        ok: true,
        plan: plan.slug,
        comped: true,
        storageAddonGib: addonGib,
      };
    }
  );

  // -------------------------------------------------------------------------
  // DELETE /super/tenants/:id/subscription
  // -------------------------------------------------------------------------
  // Entfernt ein manuell zugewiesenes (Gratis-)Abo. Danach hat der Tenant
  // keine Subscription mehr und fällt auf Trial-Limits zurück — der Owner
  // kann dann im Studio regulär über Stripe einen Plan buchen (sauberer
  // Self-Service statt DB-Handarbeit).
  //
  // Guardrail: ein Stripe-verknüpftes Abo wird NICHT gelöscht (das würde DB
  // und Stripe auseinanderlaufen lassen). Solche Abos über Archivieren/
  // Stripe-Dashboard kündigen.
  app.delete<{ Params: { id: string } }>(
    "/super/tenants/:id/subscription",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();

      const tenant = await prisma.tenant.findUnique({
        where: { id: req.params.id },
        select: { id: true, name: true },
      });
      if (!tenant) return reply.status(404).send({ error: "not_found" });

      const sub = await prisma.billingSubscription.findUnique({
        where: { tenantId: tenant.id },
        select: { stripeSubscriptionId: true, comped: true, plan: { select: { slug: true } } },
      });
      if (!sub) {
        return reply.status(409).send({
          error: "no_subscription",
          message: "Tenant hat kein Abo, das entfernt werden könnte.",
        });
      }
      if (sub.stripeSubscriptionId) {
        return reply.status(409).send({
          error: "stripe_managed",
          message:
            "Stripe-Abo kann hier nicht entfernt werden. Bitte über Archivieren bzw. das Stripe-Dashboard kündigen.",
        });
      }

      await prisma.billingSubscription.delete({
        where: { tenantId: tenant.id },
      });

      await logEvent({
        tenantId: tenant.id,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.tenant.subscription_removed",
        targetType: "tenant",
        targetId: tenant.id,
        payload: { plan: sub.plan.slug, wasComped: sub.comped },
        ipAddress: req.ip,
      });

      return { ok: true };
    }
  );

  // -------------------------------------------------------------------------
  // POST /super/tenants/:id/owner-password-reset
  // -------------------------------------------------------------------------
  // Super-Admin kann fuer einen User des Tenants einen Passwort-Reset-Link
  // generieren und an die Mail-Adresse des Users verschicken. Use-Case:
  // Owner kommt nicht rein, Self-Service-Reset funktioniert auch nicht
  // (typischerweise Mail-Probleme oder vergessene Mail-Adresse). Mit
  // diesem Endpoint kann der Support gezielt einen Reset triggern.
  //
  // Wir geben den Klartext-Token im Response zurueck — der Super-Admin
  // kann den Link dann auch telefonisch durchgeben, falls der Mail-Versand
  // selbst Teil des Problems ist. (Mail-Versand passiert trotzdem
  // best-effort — wenn die Mail-Adresse stimmt und nur Postmark hakt,
  // bringt das nichts.) Reset-TTL ist normal 24h.
  const ownerResetSchema = z.object({
    userId: z.string().uuid(),
  });
  app.post<{ Params: { id: string } }>(
    "/super/tenants/:id/owner-password-reset",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const body = ownerResetSchema.parse(req.body);

      const user = await prisma.user.findFirst({
        where: {
          id: body.userId,
          tenantId: req.params.id,
          status: "active",
        },
        select: {
          id: true,
          email: true,
          name: true,
          tenant: { select: { name: true, displayName: true } },
        },
      });
      if (!user) {
        return reply
          .status(404)
          .send({ error: "user_not_found", message: "User nicht gefunden" });
      }

      // Not if the user was disabled or got another address meanwhile.
      const setupResult = await createSetupTokenIf(
        { userId: user.id, kind: "reset" },
        (now) => now.status === "active" && now.email === user.email
      );
      if (!setupResult) {
        return reply
          .status(404)
          .send({ error: "user_not_found", message: "User nicht gefunden" });
      }
      const resetUrl = buildResetUrl(setupResult.token);

      const tpl = tmplPasswordReset({
        locale: await userMailLocale(user.id),
        displayName: user.name ?? user.email,
        tenantName: user.tenant.displayName ?? user.tenant.name,
        resetUrl,
        validHours: 24,
        // ipAddress lassen wir weg — der Super-Admin ist nicht der
        // 'requesting' User. Der Hinweis im Mail-Template ('falls du
        // das nicht angefordert hast') ist trotzdem sinnvoll.
      });
      const mailSent = await sendMail({ to: user.email, ...tpl });

      await logEvent({
        tenantId: req.params.id,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.owner.password_reset",
        targetType: "user",
        targetId: user.id,
        payload: {
          email: user.email,
          tokenId: setupResult.tokenId,
          mailSent,
        },
        ipAddress: req.ip,
      });

      return {
        ok: true,
        // Reset-Link wird zurueckgegeben damit der Super-Admin ihn
        // notfalls telefonisch durchgeben kann. Wird aber nicht
        // dauerhaft sichtbar gemacht — UI soll ihn nach 'Kopieren'
        // wieder verbergen.
        resetUrl,
        mailSent,
        expiresAt: setupResult.expiresAt,
      };
    }
  );

  // -------------------------------------------------------------------------
  // GET /super/tenants/:id/notes
  // -------------------------------------------------------------------------
  // Liste der internen Stichpunkte zu einem Tenant. Sortierung: neueste
  // zuerst (typische Timeline-Erwartung).
  app.get<{ Params: { id: string } }>(
    "/super/tenants/:id/notes",
    async (req, reply) => {
      req.requireSuperAdmin();
      const tenant = await prisma.tenant.findUnique({
        where: { id: req.params.id },
        select: { id: true },
      });
      if (!tenant) return reply.status(404).send({ error: "not_found" });

      const notes = await prisma.tenantNote.findMany({
        where: { tenantId: tenant.id },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          body: true,
          authorEmail: true,
          authorName: true,
          createdAt: true,
        },
      });
      return { notes };
    }
  );

  // -------------------------------------------------------------------------
  // POST /super/tenants/:id/notes
  // -------------------------------------------------------------------------
  const noteCreateSchema = z.object({
    body: z.string().min(1).max(2000),
  });
  app.post<{ Params: { id: string } }>(
    "/super/tenants/:id/notes",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const tenant = await prisma.tenant.findUnique({
        where: { id: req.params.id },
        select: { id: true },
      });
      if (!tenant) return reply.status(404).send({ error: "not_found" });

      const body = noteCreateSchema.parse(req.body);
      const note = await prisma.tenantNote.create({
        data: {
          tenantId: tenant.id,
          body: body.body,
          authorId: sa.admin.id,
          authorEmail: sa.admin.email,
          authorName: sa.admin.displayName,
        },
        select: {
          id: true,
          body: true,
          authorEmail: true,
          authorName: true,
          createdAt: true,
        },
      });

      await logEvent({
        tenantId: tenant.id,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.tenant.note_added",
        targetType: "tenant_note",
        targetId: note.id,
        payload: { bodyLength: body.body.length },
        ipAddress: req.ip,
      });

      return reply.status(201).send({ note });
    }
  );

  // -------------------------------------------------------------------------
  // DELETE /super/tenants/:id/notes/:noteId
  // -------------------------------------------------------------------------
  app.delete<{ Params: { id: string; noteId: string } }>(
    "/super/tenants/:id/notes/:noteId",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const note = await prisma.tenantNote.findFirst({
        where: { id: req.params.noteId, tenantId: req.params.id },
        select: { id: true },
      });
      if (!note) return reply.status(404).send({ error: "not_found" });

      await prisma.tenantNote.delete({ where: { id: note.id } });

      await logEvent({
        tenantId: req.params.id,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.tenant.note_deleted",
        targetType: "tenant_note",
        targetId: note.id,
        payload: {},
        ipAddress: req.ip,
      });

      return { ok: true };
    }
  );
}

// =============================================================================
// Marketing-E-Mail-Einstellungen (Super-Admin)
// =============================================================================

/**
 * Erweitert registerSuperTenantRoutes um:
 *
 *   GET  /super/marketing-config          — globaler Kill-Switch + Statistik
 *   PUT  /super/marketing-config          — globalen Kill-Switch setzen
 *   PUT  /super/tenants/:id/marketing-emails — per-Tenant Override
 */
export async function registerSuperMarketingRoutes(app: FastifyInstance) {
  // Gate: every route here needs a super admin. Checked before any handler
  // runs, so no handler can read or write before its own check.
  app.addHook("preHandler", async (req) => {
    req.requireSuperAdmin();
  });

  // -------------------------------------------------------------------------
  // GET /super/marketing-config
  // -------------------------------------------------------------------------
  app.get("/super/marketing-config", async (req) => {
    req.requireSuperAdmin();

    const [cfgRow, total, optedOut] = await Promise.all([
      prisma.systemConfig.findUnique({
        where: { key: "marketing_emails_enabled" },
      }),
      prisma.billingSubscription.count({ where: { comped: false } }),
      prisma.billingSubscription.count({
        where: { comped: false, marketingEmailsEnabled: false },
      }),
    ]);

    return {
      globalEnabled: cfgRow ? cfgRow.value === "true" : true,
      stats: {
        totalSubscriptions: total,
        optedOut,
        optedIn: total - optedOut,
      },
    };
  });

  // -------------------------------------------------------------------------
  // PUT /super/marketing-config
  // -------------------------------------------------------------------------
  app.put("/super/marketing-config", async (req, reply) => {
    const sa = req.requireSuperAdmin();
    const body = z
      .object({ globalEnabled: z.boolean() })
      .safeParse(req.body);
    if (!body.success)
      return reply.status(400).send({ error: "invalid_body" });

    await prisma.systemConfig.upsert({
      where: { key: "marketing_emails_enabled" },
      create: {
        key: "marketing_emails_enabled",
        value: body.data.globalEnabled ? "true" : "false",
      },
      update: { value: body.data.globalEnabled ? "true" : "false" },
    });

    await logEvent({
      tenantId: null,
      actorType: "super_admin",
      actorId: sa.admin.id,
      action: "super.marketing.global_toggle",
      targetType: "system_config",
      targetId: "marketing_emails_enabled",
      payload: { globalEnabled: body.data.globalEnabled },
      ipAddress: req.ip,
    });

    return { ok: true, globalEnabled: body.data.globalEnabled };
  });

  // -------------------------------------------------------------------------
  // PUT /super/tenants/:id/marketing-emails
  // Per-Tenant Override (Super-Admin kann für einzelne Tenants übersteuern)
  // -------------------------------------------------------------------------
  /**
   * Fusszeile der ausgehenden Mails.
   *
   * Existiert, damit eine Instanz gebrandet werden kann, ohne .env anzufassen
   * — auf einem Server ohne Shell-Zugang war das sonst nicht moeglich.
   * Ein hier gesetzter Wert ueberstimmt MAIL_FOOTER_TEXT/-URL; leeren lassen
   * faellt auf die Umgebung und dann auf den uebersetzten Standard zurueck.
   */
  app.get("/super/mail-footer", async () => {
    const current = await readMailFooterSettings();
    return {
      ...current,
      // Damit die Oberflaeche zeigen kann, was ohne Eintrag greifen wuerde.
      envText: config.MAIL_FOOTER_TEXT ?? null,
      envUrl: config.MAIL_FOOTER_URL ?? null,
    };
  });

  app.put("/super/mail-footer", async (req, reply) => {
    const body = z
      .object({
        text: z.string().max(300).nullable(),
        url: z.union([z.string().url(), z.literal(""), z.null()]),
      })
      .safeParse(req.body);
    if (!body.success)
      return reply.status(400).send({ error: "invalid_body" });

    await setInstanceSetting(KEY_MAIL_FOOTER_TEXT, body.data.text);
    await setInstanceSetting(KEY_MAIL_FOOTER_URL, body.data.url || null);

    await logEvent({
      tenantId: null,
      actorType: "super_admin",
      actorId: req.requireSuperAdmin().admin.id,
      action: "super.mail_footer.update",
      targetType: "system_config",
      targetId: KEY_MAIL_FOOTER_TEXT,
      payload: {
        hasText: Boolean(body.data.text),
        hasUrl: Boolean(body.data.url),
      },
    });

    return readMailFooterSettings();
  });

  app.put<{ Params: { id: string } }>(
    "/super/tenants/:id/marketing-emails",
    async (req, reply) => {
      const sa = req.requireSuperAdmin();
      const body = z
        .object({ enabled: z.boolean() })
        .safeParse(req.body);
      if (!body.success)
        return reply.status(400).send({ error: "invalid_body" });

      const updated = await prisma.billingSubscription.updateMany({
        where: { tenantId: req.params.id },
        data: { marketingEmailsEnabled: body.data.enabled },
      });
      if (updated.count === 0)
        return reply.status(404).send({ error: "no_subscription" });

      await logEvent({
        tenantId: req.params.id,
        actorType: "super_admin",
        actorId: sa.admin.id,
        action: "super.marketing.per_tenant_override",
        targetType: "billing_subscription",
        targetId: req.params.id,
        payload: { enabled: body.data.enabled },
        ipAddress: req.ip,
      });

      return { ok: true, enabled: body.data.enabled };
    }
  );
}
