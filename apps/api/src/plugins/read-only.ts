/**
 * Lumio API — Read-Only-Mode-Enforcement
 *
 * Wenn ein Tenant trial-expired ist (readOnlySince != null in der
 * BillingSubscription), darf er nur noch lesen. Schreibvorgänge (POST/
 * PUT/PATCH/DELETE) werden mit 409 read_only abgewiesen.
 *
 * Pattern: preHandler-Hook im /api/v1-Scope. Wir greifen nur wenn:
 *   - BILLING_ENABLED ist true (Self-Host ohne Billing nutzt das nicht)
 *   - Request belongs to a studio (see studioOf)
 *   - Method ist nicht GET/HEAD/OPTIONS
 *   - URL ist nicht in der Allowlist (Billing-Endpoints müssen erreichbar
 *     bleiben damit der User upgraden kann; Auth/Logout auch)
 *
 * Caching: Wir lesen die Subscription PRO Request. Bei hoher Last
 * lohnt sich ein Memory-Cache (5-Sek-TTL pro Tenant) — aber heute ist
 * der DB-Call billig und Korrektheit > Performance. Reaktivierung
 * nach Karten-Hinterlegung muss sofort wirken.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { prisma } from "../db.js";
import { config } from "../config.js";
import { resolveGalleryBySlug } from "../services/gallery-lookup.js";
import { resolvePageBySlug } from "../services/landing-page-lookup.js";

/** URLs die auch im read-only-Zustand schreiben dürfen.
 * Pfad-Prefixe ohne /api/v1. Match per startsWith. */
const READ_ONLY_ALLOWLIST = [
  "/billing/", // Billing-Endpoints für Upgrade + Portal
  "/auth/", // Login/Logout/2FA
  "/signup", // Bestehende Tenants nutzen es nicht, aber harmlos
  "/super/", // Plattform-Admin kann immer
  "/c/", // Kundenportal: Anmelden/Abmelden aendert keine Studio-Daten (#100)
];

/** Requesting the deletion of the studio and cancelling it. Exact paths, so
 *  nothing else under /account/ slips through. */
const DELETION_REQUEST_PATH = "/account/delete-request";
const DELETION_CANCEL_PATH = "/account/delete-request/cancel";

/** Everything that starts or continues a paid subscription. */
const SUBSCRIPTION_PREFIX = "/billing/subscription";

function isWritableMethod(method: string): boolean {
  return !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
}

/** The route that will run, without /api/v1. Not the raw URL: the router
 *  decodes it, so /billing/%73ubscription reaches the same handler. */
function routePath(req: FastifyRequest): string {
  return (req.routeOptions.url ?? "").replace(/^\/api\/v1/, "");
}

/**
 * The studio a request changes. In the studio that is the tenant of the
 * session. The visitor routes carry a gallery, page or upload link in their
 * path, and its studio counts: visitors have no session, and the host can
 * resolve to no studio or to another one. "" = no such gallery, page or link,
 * the route answers itself.
 */
async function studioOf(req: FastifyRequest): Promise<string> {
  const route = (req.routeOptions.url ?? "").replace(/^\/api\/v1/, "");
  const params = req.params as { slug?: string; token?: string };
  const select = { tenantId: true } as const;
  if (/^\/g\/:slug(\/|$)/.test(route)) {
    return (await resolveGalleryBySlug(req, params.slug!, { select }))?.tenantId ?? "";
  }
  if (/^\/p\/:slug(\/|$)/.test(route)) {
    return (await resolvePageBySlug(req, params.slug!, { select }))?.tenantId ?? "";
  }
  if (/^\/u\/:token(\/|$)/.test(route)) {
    const link = await prisma.uploadLink.findUnique({
      where: { token: params.token! },
      select: { gallery: { select } },
    });
    return link?.gallery.tenantId ?? "";
  }
  return req.tenantId;
}

export function registerReadOnlyEnforcement(app: FastifyInstance) {
  if (!config.BILLING_ENABLED) return;

  app.addHook("preHandler", async (req, reply) => {
    // Nur Schreibmethoden
    if (!isWritableMethod(req.method)) return;
    // Allowlist: Billing + Auth dürfen immer schreiben
    const path = routePath(req);
    const allowlisted = READ_ONLY_ALLOWLIST.some((prefix) => path.startsWith(prefix));
    if (allowlisted && !path.startsWith(SUBSCRIPTION_PREFIX)) return;
    const tenantId = await studioOf(req);
    if (!tenantId) return;

    // Self-Service-Deletion-Karenzphase: Tenant ist 'pending_deletion'.
    // Schreibvorgaenge sperren — der User kann sein Studio nicht mehr
    // veraendern, aber Login + Lesezugriff bleibt (damit er Daten
    // exportieren oder die Loeschung zuruecknehmen kann). Account-Routes
    // (Cancel-Endpoint) sind ebenfalls allowlisted, damit Reaktivierung
    // funktioniert.
    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        status: true,
        selfDeletionScheduledFor: true,
      },
    });
    if (tenant?.status === "pending_deletion") {
      // This includes paying: the money would be charged for a studio that is
      // deleted anyway. The owner has to cancel the deletion first.
      // Cancel-Endpoint allow-listen (sonst kann der User nicht
      // reaktivieren) — aber alles andere blockieren.
      if (path !== DELETION_CANCEL_PATH) {
        return reply.status(409).send({
          error: "pending_deletion",
          message:
            "Dieses Studio wurde zur Loeschung angemeldet. Schreibvorgaenge sind gesperrt — du kannst die Loeschung in den Account-Settings zuruecknehmen.",
          scheduledFor: tenant.selfDeletionScheduledFor?.toISOString(),
        });
      }
    }

    if (allowlisted) return;

    // Both work without a paid plan: the subscription is cancelled with the
    // deletion request, so the studio often becomes read-only during the
    // grace period and could otherwise not be kept any more.
    if (path === DELETION_REQUEST_PATH || path === DELETION_CANCEL_PATH) return;

    const sub = await prisma.billingSubscription.findUnique({
      where: { tenantId },
      select: { readOnlySince: true, status: true },
    });
    // Keine Subscription = Self-Host-Tenant ohne Billing-Setup — durchlassen.
    // Subscription aktiv/trialing/past_due = ok solange readOnlySince null.
    if (!sub || sub.readOnlySince === null) return;

    // Read-only — Schreibvorgang ablehnen
    return reply.status(409).send({
      error: "read_only",
      message:
        "Dieser Account ist im Read-only-Modus. Bitte abonniere einen Plan, um wieder Änderungen vorzunehmen.",
      readOnlySince: sub.readOnlySince.toISOString(),
      // UI nutzt diesen Code um den Upgrade-Banner anzuzeigen.
      readOnlyReason:
        sub.status === "trialing" ? "trial_expired" : "subscription_inactive",
    });
  });
}

/** Helper für Routen die explizit den read-only-State prüfen wollen
 * (z.B. eine eigene Fehler-Message). Returnt `true` wenn der Request
 * blockiert werden sollte. */
export async function isTenantReadOnly(
  req: FastifyRequest
): Promise<boolean> {
  if (!config.BILLING_ENABLED || !req.tenantId) return false;
  const sub = await prisma.billingSubscription.findUnique({
    where: { tenantId: req.tenantId },
    select: { readOnlySince: true },
  });
  return Boolean(sub?.readOnlySince);
}
