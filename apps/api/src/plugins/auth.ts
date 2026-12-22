/**
 * Lumio API — Auth & Tenant Plugins
 *
 * Hängt zwei Decorator-Felder an jeden Request:
 *
 *   request.session:  null | { user, session }    — nur wenn Cookie gesetzt + gültig
 *   request.tenantId: string                      — aktiver Tenant (immer gesetzt)
 *
 * Plus zwei Hilfen:
 *
 *   request.requireAuth():    wirft 401, wenn nicht eingeloggt
 *   request.requireOwner():   wirft 403, wenn user.role !== "owner"
 *   request.requireNotImpersonated(): like requireAuth, but answers 403
 *                             impersonation_not_allowed in a super-admin
 *                             impersonation session
 *
 * Tenant-Auflösung (in dieser Reihenfolge):
 *   1) Eingeloggter User → user.tenantId
 *   2) X-Lumio-Tenant    → tenants.slug = Header
 *   3) Subdomain         → tenants.slug = <label> of <label>.<LUMIO_DOMAIN_BASE>;
 *                          an existing slug owner always keeps this host
 *   4) Custom Domain     → tenants.custom_domain = Host-Header, never for
 *                          platform hosts (see lib/reserved-host)
 *   5) Single-Mode       → der einzige Tenant
 *   6) Sonst             → "" (im multi-Mode unauflösbar)
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import fp from "fastify-plugin";

import { config } from "../config.js";
import { prisma } from "../db.js";
import { isTenantOperational, suspendedByBillingWhere } from "../services/tenant.js";
import { getDefaultTenantId } from "../bootstrap.js";
import { validateSession, type SessionContext } from "../services/auth.js";
import { validateApiToken } from "../services/apiToken.js";
import { normalizeHost } from "../lib/reserved-host.js";
import { customDomainBlock } from "../lib/custom-domain.js";
import { billingOnlyRule } from "./billing-only.js";

export const SESSION_COOKIE = "lumio_session";

/**
 * Thrown by requireNotImpersonated(). The error handler in server.ts turns
 * it into 403 { error: "impersonation_not_allowed" } (it sends err.name as
 * the error code).
 */
export class ImpersonationNotAllowedError extends Error {
  readonly statusCode = 403;
  constructor() {
    super("not allowed in an impersonation session");
    this.name = "impersonation_not_allowed";
  }
}

declare module "fastify" {
  interface FastifyRequest {
    session: SessionContext | null;
    tenantId: string;
    requireAuth(): SessionContext;
    requireOwner(): SessionContext;
    /** For actions that create or change something that outlives the
     *  one-hour impersonation session: login credentials, second factors,
     *  recovery codes, API tokens, team membership and roles, webhooks and
     *  exports. */
    requireNotImpersonated(): SessionContext;
  }
}

/** What identifies the caller of a request. */
export type Credentials = Pick<FastifyRequest, "cookies" | "headers" | "ip">;

/**
 * The valid session behind the cookie or bearer token, or null. Looks at the
 * current state every time, so long-lived connections (routes/ws.ts) can ask
 * again whether the caller still has access.
 *
 * Null for the owner of a studio that billing suspended, unless the caller
 * passes `allowBillingOnly` and limits that session itself.
 */
export async function resolveSession(
  req: Credentials,
  opts: { allowBillingOnly?: boolean } = {}
): Promise<SessionContext | null> {
  // 1a) Session aus Cookie auflösen
  const token = req.cookies?.[SESSION_COOKIE];
  if (token) {
    const session = await validateSession(token, opts);
    if (session) return session;
  }

  // 1b) Bearer-Token (Plugin/CLI) — wenn kein Cookie-Session da ist.
  //     Cookie hat Priorität, weil Browser-Sessions die Norm sind. Plugins
  //     schicken nur Authorization, nie Cookies.
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) {
    const bearer = authHeader.slice("Bearer ".length).trim();
    const result = await validateApiToken(bearer);
    if (result) {
      // User-Daten holen, damit req.session dieselbe Shape hat wie bei
      // Cookie-Auth. SessionContext erwartet {user, session} — bei
      // Bearer-Tokens haben wir keine 'session'-Row, also bauen wir
      // eine pseudo aus dem ApiToken-Eintrag.
      // Load the tenant status with the user: a token must follow the
      // same rule as cookie sessions (validateSession), so suspended or
      // archived tenants lose access, pending_deletion keeps it.
      const row = await prisma.user.findUnique({
        where: { id: result.userId },
        include: { tenant: { select: { status: true } } },
      });
      if (
        row &&
        row.status === "active" &&
        isTenantOperational(row.tenant.status)
      ) {
        const { tenant: _tenant, ...user } = row;
        // Pseudo-Session-Objekt, damit req.session dieselbe Shape hat
        // wie bei Cookie-Login. Wir haben keine echte sessions-Row,
        // nutzen die Token-ID stattdessen — die Felder werden in
        // den Routen entweder gar nicht oder nur als Anzeige verwendet.
        return {
          user,
          session: {
            id: result.tokenId,
            userId: user.id,
            tokenHash: "",
            expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
            ipAddress: req.ip,
            userAgent: req.headers["user-agent"] ?? null,
            impersonatedBySuperAdminId: null,
            createdAt: new Date(),
          },
          isImpersonated: false,
          billingOnly: false,
        };
      }
    }
  }
  return null;
}

async function plugin(app: FastifyInstance) {
  app.decorateRequest("session", null);
  app.decorateRequest("tenantId", "");

  app.decorateRequest("requireAuth", function (this: FastifyRequest) {
    if (!this.session) {
      throw app.httpErrors.unauthorized("authentication required");
    }
    return this.session;
  });

  app.decorateRequest("requireOwner", function (this: FastifyRequest) {
    const s = this.requireAuth();
    if (s.user.role !== "owner" && s.user.role !== "admin") {
      throw app.httpErrors.forbidden("owner role required");
    }
    return s;
  });

  app.decorateRequest("requireNotImpersonated", function (this: FastifyRequest) {
    const s = this.requireAuth();
    if (s.isImpersonated) {
      throw new ImpersonationNotAllowedError();
    }
    return s;
  });

  app.addHook("preHandler", async (req: FastifyRequest, reply: FastifyReply) => {
    // 1. Session aus Cookie oder Bearer-Token
    req.session = await resolveSession(req, { allowBillingOnly: true });

    // Suspended by billing: the owner reaches the billing page, nothing else.
    if (req.session?.billingOnly) {
      const rule = billingOnlyRule(req.method, req.routeOptions.url);
      if (rule === "deny") {
        return reply.status(403).send({
          error: "billing_suspended",
          message:
            "This studio is suspended because of a missing payment. Choose a plan to reactivate it.",
        });
      }
      if (rule === "anonymous") req.session = null;
    }

    // 2. Tenant auflösen
    req.tenantId = await resolveTenant(req);
  });
}

async function resolveTenant(req: FastifyRequest): Promise<string> {
  // (1) Eingeloggter User. Hat absolute Priorität — wenn ein Cookie
  //     einen Tenant A trägt, kann ein X-Lumio-Tenant-Header für
  //     Tenant B das NICHT überstimmen. Sonst hätte jemand mit einem
  //     gültigen Cookie für A einfach durch Header-Manipulation auf
  //     B zugreifen können.
  if (req.session?.user.tenantId) {
    return req.session.user.tenantId;
  }

  // (2) Expliziter X-Lumio-Tenant-Header. Vor allem für die Mobile-App
  //     gedacht, die über die nackte API-URL (z.B. studio.lumio-cloud.de)
  //     spricht — ohne Subdomain, ohne Custom-Domain. Der Header
  //     trägt den Tenant-Slug; wir matchen auf tenants.slug.
  //
  //     Sicherheit: nur akzeptiert wenn KEIN Session-Cookie da ist
  //     (siehe oben). Wer eine Login-Anfrage mit Header schickt, kann
  //     nur Tenants ansprechen, in denen er auch Credentials hat —
  //     der Login-Pfad prüft tenantId + email zusammen.
  const headerSlug = req.headers["x-lumio-tenant"];
  if (typeof headerSlug === "string" && headerSlug.length > 0) {
    const slug = headerSlug.trim().toLowerCase();
    if (/^[a-z0-9-]+$/.test(slug) && slug.length <= 40) {
      const byHeader = await prisma.tenant.findUnique({
        where: { slug },
        select: { id: true, status: true },
      });
      if (byHeader && isTenantOperational(byHeader.status)) return byHeader.id;
    }
  }

  // (3) Subdomain owner and (4) custom domain.
  //
  // A custom domain may lie under the base domain (a super admin can give
  // mueller.<base> to tenant "studio-mueller"), but it must never win over
  // a host that already means something else (customDomainBlock, the same
  // rule /internal/tls-ask and tenantPublicOrigin use):
  //  - <label>.<base> belongs to the tenant whose slug is <label>, if one
  //    exists (whatever its status); a custom-domain row for that host only
  //    applies when no tenant has that slug.
  //  - Platform hosts (the base domain, www./studio./api./admin./app., the
  //    PUBLIC_URL host) are never looked up as a custom domain; they go to
  //    the fallback below.
  // Otherwise another tenant's row could take over those hosts.
  const host = normalizeHost((req.headers.host ?? "").split(":")[0]);
  if (host) {
    const block = await customDomainBlock(host);
    if (block?.kind === "slug") {
      if (isTenantOperational(block.owner.status)) return block.owner.id;
    } else if (!block) {
      const byDomain = await prisma.tenant.findFirst({
        where: {
          customDomain: host,
          status: { in: ["active", "pending_deletion"] },
        },
        select: { id: true },
      });
      if (byDomain) return byDomain.id;
    }
  }

  // (5) Single-Mode-Fallback
  const single = await getDefaultTenantId();
  if (single) return single;

  // (6) Im multi-Mode ohne Auflösung — Caller entscheidet, ob das ein Fehler ist.
  //     Wir setzen einen leeren String, jede Route die einen Tenant braucht,
  //     prüft das selbst (oder via requireTenant()).
  return "";
}

/**
 * The studio that billing suspended and whose own host (<slug>.<base> or
 * custom domain) this is, or "". Only for showing the sign-in form there:
 * resolveTenant() keeps ignoring such a studio, so everything public of it
 * stays offline.
 */
export async function billingSuspendedTenantOfHost(req: FastifyRequest): Promise<string> {
  if (!config.BILLING_ENABLED) return "";
  const host = normalizeHost((req.headers.host ?? "").split(":")[0]);
  if (!host) return "";
  const block = await customDomainBlock(host);
  if (block?.kind === "platform") return "";
  const tenant = await prisma.tenant.findFirst({
    where: {
      ...(block ? { id: block.owner.id } : { customDomain: host }),
      ...suspendedByBillingWhere(),
    },
    select: { id: true },
  });
  return tenant?.id ?? "";
}

export default fp(plugin, { name: "lumio-auth" });
