/**
 * Lumio API — customer portal, public side (#100)
 *
 * No studio login. The tenant comes from the request host, as for /g and /p.
 * Everything here answers 404 when the studio has customer accounts off.
 *
 *   GET  /c/info    — studio name + branding for the sign-in page
 *   POST /c/login   — request a sign-in link (always the same answer)
 *   POST /c/auth    — redeem a sign-in link (button on the link page)
 *   GET  /c/me      — the signed-in customer and what is assigned to them
 *   GET  /c/folders/:id — one assigned folder: path, subfolders, galleries
 *   GET  /c/covers/:gallerySlug — redirect to a short-lived cover image
 *   POST /c/logout  — end the session
 *
 * Concept and security notes: the customer accounts doc linked in #100.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { prisma } from "../db.js";
import { logEvent } from "../services/audit.js";
import { resolveFaviconUrl, resolveGalleryBranding } from "../services/branding.js";
import {
  CUSTOMER_COOKIE,
  LOGIN_LINKS_PER_WINDOW,
  LOGIN_TOKEN_MINUTES,
  createCustomerLoginToken,
  createCustomerSession,
  customerAccountsAvailable,
  customerCookieOpts,
  customerGrantWhere,
  deleteCustomerSession,
  loadCustomer,
  recentLoginLinkCount,
  redeemCustomerLoginToken,
} from "../services/customer-auth.js";
import { sendMail, tmplCustomerLogin } from "../services/mail.js";
import { tenantMailLocale } from "../services/mail-i18n.js";
import { tenantMailBranding } from "../services/notifier.js";
import { isFeatureEnabled } from "../services/feature-flags.js";
import { tenantPublicOrigin } from "../services/tenant.js";
import {
  customerFolderView,
  customerGalleryCover,
  listCustomerFolders,
  listCustomerGalleries,
} from "../services/customer-galleries.js";
import { presignGet } from "../services/storage.js";

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(255),
});
const authSchema = z.object({ token: z.string().min(16).max(200) });

/** Studio name and look for portal pages. */
async function studioLook(tenantId: string) {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { name: true, displayName: true },
  });
  const branding = await resolveGalleryBranding({
    galleryBrandingId: null,
    tenantId,
  });
  return {
    studioName: tenant?.displayName ?? tenant?.name ?? null,
    branding,
    faviconUrl: await resolveFaviconUrl(tenantId, branding?.faviconUrl),
  };
}

/** Sends a sign-in link to a customer of this tenant. Used by the login
 *  form and by the studio's "invite". Returns whether the mail went out. */
export async function sendCustomerLoginLink(opts: {
  customer: { id: string; email: string; name: string | null; tenantId: string; locale: string | null };
  kind: "login" | "invite";
  ip?: string | null;
}): Promise<{ sent: boolean; url: string }> {
  const token = await createCustomerLoginToken({
    customerId: opts.customer.id,
    kind: opts.kind,
    ip: opts.ip,
  });
  const tenant = await prisma.tenant.findUniqueOrThrow({
    where: { id: opts.customer.tenantId },
    select: { slug: true, customDomain: true, name: true, displayName: true },
  });
  const url = `${await tenantPublicOrigin(tenant)}/c/auth#${token}`;
  const studioName = tenant.displayName ?? tenant.name;
  const tpl = tmplCustomerLogin({
    kind: opts.kind,
    studioName,
    name: opts.customer.name,
    url,
    valid: opts.kind === "invite" ? 7 : LOGIN_TOKEN_MINUTES,
    branding: (await tenantMailBranding(opts.customer.tenantId)) ?? {
      brandName: studioName,
    },
    locale: await tenantMailLocale(opts.customer.tenantId),
  });
  const sent = await sendMail({ to: opts.customer.email, ...tpl });
  return { sent, url };
}

export async function registerCustomerPortalRoutes(app: FastifyInstance) {
  // -------------------------------------------------------------------------
  // GET /c/info
  // -------------------------------------------------------------------------
  app.get("/c/info", async (req, reply) => {
    if (!(await customerAccountsAvailable(req.tenantId))) {
      return reply.status(404).send({ error: "not_available" });
    }
    return studioLook(req.tenantId);
  });

  // -------------------------------------------------------------------------
  // POST /c/login
  // -------------------------------------------------------------------------
  // Always answers { ok: true }, whether the address has an account or not,
  // so nobody can find out who is a customer. The mail goes out in the
  // background, so the response time doesn't tell either.
  app.post(
    "/c/login",
    { config: { rateLimit: { max: 5, timeWindow: "15 minutes" } } },
    async (req, reply) => {
      if (!(await customerAccountsAvailable(req.tenantId))) {
        return reply.status(404).send({ error: "not_available" });
      }
      const { email } = loginSchema.parse(req.body);
      const customer = await prisma.customer.findUnique({
        where: { tenantId_email: { tenantId: req.tenantId, email } },
        select: {
          id: true,
          email: true,
          name: true,
          tenantId: true,
          locale: true,
          status: true,
        },
      });
      if (customer && customer.status === "active") {
        const ip = req.ip;
        void (async () => {
          try {
            if ((await recentLoginLinkCount(customer.id)) >= LOGIN_LINKS_PER_WINDOW) {
              await logEvent({
                tenantId: customer.tenantId,
                actorType: "customer",
                actorId: customer.id,
                action: "customer.login_link_throttled",
                ipAddress: ip,
              });
              return;
            }
            await sendCustomerLoginLink({ customer, kind: "login", ip });
            await logEvent({
              tenantId: customer.tenantId,
              actorType: "customer",
              actorId: customer.id,
              action: "customer.login_link_requested",
              ipAddress: ip,
            });
          } catch (err) {
            req.log.warn({ err }, "customer login link failed");
          }
        })();
      } else {
        // For the security overview: someone asks for links for addresses
        // that are not (active) customers. The address itself is not kept,
        // it may belong to anybody. Logged in the background like the mail,
        // so the response time is the same either way.
        const ip = req.ip;
        const tenantId = req.tenantId;
        void logEvent({
          tenantId,
          actorType: "system",
          action: "customer.login_unknown",
          ipAddress: ip,
          payload: { reason: customer ? "disabled" : "unknown_email" },
        }).catch(() => {});
      }
      return { ok: true };
    }
  );

  // -------------------------------------------------------------------------
  // POST /c/auth
  // -------------------------------------------------------------------------
  app.post(
    "/c/auth",
    { config: { rateLimit: { max: 20, timeWindow: "15 minutes" } } },
    async (req, reply) => {
      if (!(await customerAccountsAvailable(req.tenantId))) {
        return reply.status(404).send({ error: "not_available" });
      }
      const { token } = authSchema.parse(req.body);
      const customerId = await redeemCustomerLoginToken(token, req.tenantId);
      if (!customerId) {
        await logEvent({
          tenantId: req.tenantId,
          actorType: "system",
          action: "customer.login_failed",
          ipAddress: req.ip,
          payload: { reason: "link_invalid" },
        });
        return reply.status(400).send({ error: "link_invalid" });
      }
      const sessionToken = await createCustomerSession({
        customerId,
        ip: req.ip,
        userAgent: req.headers["user-agent"] ?? null,
      });
      await logEvent({
        tenantId: req.tenantId,
        actorType: "customer",
        actorId: customerId,
        action: "customer.login",
        ipAddress: req.ip,
      });
      reply.setCookie(CUSTOMER_COOKIE, sessionToken, customerCookieOpts(req));
      return { ok: true };
    }
  );

  // -------------------------------------------------------------------------
  // GET /c/me
  // -------------------------------------------------------------------------
  app.get("/c/me", async (req, reply) => {
    const ctx = await loadCustomer(req);
    if (!ctx) return reply.status(401).send({ error: "not_signed_in" });

    const pagesOn = await isFeatureEnabled(req.tenantId, "landing_pages");
    const grants = pagesOn
      ? await prisma.customerGrant.findMany({
          where: { ...customerGrantWhere(ctx.customer), landingPageId: { not: null } },
          select: {
            landingPage: {
              select: {
                id: true,
                slug: true,
                title: true,
                isStudioDefault: true,
                _count: { select: { galleries: true } },
                updatedAt: true,
              },
            },
          },
        })
      : [];
    const seen = new Set<string>();
    const pages = grants
      .map((g) => g.landingPage)
      .filter((p): p is NonNullable<typeof p> => !!p && !seen.has(p.id) && !!seen.add(p.id))
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .map((p) => ({
        slug: p.slug,
        title: p.title,
        isStudioDefault: p.isStudioDefault,
        galleryCount: p._count.galleries,
      }));

    return {
      customer: {
        email: ctx.customer.email,
        name: ctx.customer.name,
        org: ctx.org ? { name: ctx.org.name } : null,
      },
      ...(await studioLook(req.tenantId)),
      pages,
      galleries: await listCustomerGalleries(ctx.customer),
      folders: await listCustomerFolders(ctx.customer),
    };
  });

  // -------------------------------------------------------------------------
  // GET /c/folders/:id
  // -------------------------------------------------------------------------
  app.get<{ Params: { id: string } }>("/c/folders/:id", async (req, reply) => {
    const ctx = await loadCustomer(req);
    if (!ctx) return reply.status(401).send({ error: "not_signed_in" });
    const id = z.string().uuid().safeParse(req.params.id);
    // Unknown and foreign folders answer alike: nothing to learn about the
    // studio's folder tree from outside the customer's own part of it.
    if (!id.success) return reply.status(404).send({ error: "not_found" });
    const view = await customerFolderView(ctx.customer, id.data);
    if (!view) return reply.status(404).send({ error: "not_found" });
    return { ...view, ...(await studioLook(req.tenantId)), customer: {
      email: ctx.customer.email,
      name: ctx.customer.name,
      org: ctx.org ? { name: ctx.org.name } : null,
    } };
  });

  // -------------------------------------------------------------------------
  // GET /c/covers/:gallerySlug
  // -------------------------------------------------------------------------
  // A stable same-origin URL for the card image that re-checks the access on
  // every request, like the page covers.
  app.get<{ Params: { gallerySlug: string } }>(
    "/c/covers/:gallerySlug",
    async (req, reply) => {
      const ctx = await loadCustomer(req);
      if (!ctx) return reply.status(401).send({ error: "not_signed_in" });
      const key = await customerGalleryCover(ctx.customer, req.params.gallerySlug);
      if (!key) return reply.status(404).send({ error: "not_found" });
      const url = await presignGet({ key, ttlSeconds: 10 * 60 });
      reply.header("Cache-Control", "private, max-age=120");
      return reply.redirect(url);
    }
  );

  // -------------------------------------------------------------------------
  // POST /c/logout
  // -------------------------------------------------------------------------
  app.post("/c/logout", async (req, reply) => {
    const token = req.cookies?.[CUSTOMER_COOKIE];
    if (token) await deleteCustomerSession(token);
    reply.clearCookie(CUSTOMER_COOKIE, { path: "/" });
    return { ok: true };
  });
}
