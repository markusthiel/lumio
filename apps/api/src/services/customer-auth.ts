/**
 * Lumio API — customer accounts: magic-link login and sessions (#100)
 *
 * Customers of a studio sign in with their email address only: they get a
 * one-time link, the link opens a page with a button, and only that click
 * redeems the token (mail scanners in companies open links in advance and
 * would otherwise use it up). After that, a session cookie of its own —
 * separate from studio and super-admin sessions — identifies the customer.
 *
 * Tokens and sessions are random values; only their SHA-256 is stored.
 * Every lookup is scoped to the tenant of the request's domain, so a session
 * from studio A never works on studio B, even for the same address.
 */
import type { FastifyRequest } from "fastify";
import { randomBytes, createHash } from "node:crypto";

import { prisma } from "../db.js";
import { isStudioArchived } from "./studio-archive.js";
import { isTenantPubliclyVisible } from "./tenant.js";
import { generateAccessToken } from "./ids.js";
import {
  coveringFolderGrant,
  folderGrantsFor,
  isInSubtree,
  loadFolders,
  type FolderGrant,
} from "./customer-folders.js";

export const CUSTOMER_COOKIE = "lumio_customer";

/** A login link from the login form: short, used once. */
export const LOGIN_TOKEN_MINUTES = 15;
/** The first link of an invitation from the studio. */
export const INVITE_TOKEN_DAYS = 7;
/** Session lifetime, like studio sessions. */
export const CUSTOMER_SESSION_DAYS = 30;
/** At most this many login links per customer and window (on top of the
 *  route's rate limit per IP). */
export const LOGIN_LINKS_PER_WINDOW = 5;
export const LOGIN_LINK_WINDOW_MINUTES = 15;

export function hashCustomerToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export function customerCookieOpts(req: FastifyRequest) {
  return {
    path: "/",
    httpOnly: true,
    sameSite: "lax" as const,
    secure: req.protocol === "https",
    maxAge: CUSTOMER_SESSION_DAYS * 24 * 60 * 60,
  };
}

/** Whether the studio of this request offers customer accounts at all. */
export async function customerAccountsAvailable(
  tenantId: string
): Promise<boolean> {
  if (!tenantId) return false;
  const t = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { customerAccountsEnabled: true, status: true },
  });
  return (
    !!t &&
    t.customerAccountsEnabled &&
    isTenantPubliclyVisible(t.status) &&
    !(await isStudioArchived(tenantId))
  );
}

/** Creates a login link token for a customer. Returns the plain token. */
export async function createCustomerLoginToken(opts: {
  customerId: string;
  kind: "login" | "invite";
  ip?: string | null;
}): Promise<string> {
  const token = newToken();
  const ms =
    opts.kind === "invite"
      ? INVITE_TOKEN_DAYS * 24 * 60 * 60 * 1000
      : LOGIN_TOKEN_MINUTES * 60 * 1000;
  await prisma.customerLoginToken.create({
    data: {
      customerId: opts.customerId,
      tokenHash: hashCustomerToken(token),
      kind: opts.kind,
      requestedIp: opts.ip ?? null,
      expiresAt: new Date(Date.now() + ms),
    },
  });
  return token;
}

/** How many login links were created for this customer in the window. */
export async function recentLoginLinkCount(customerId: string): Promise<number> {
  return prisma.customerLoginToken.count({
    where: {
      customerId,
      createdAt: {
        gte: new Date(Date.now() - LOGIN_LINK_WINDOW_MINUTES * 60 * 1000),
      },
    },
  });
}

/**
 * Redeems a login token for the tenant of the request: valid, unused, not
 * expired, customer active. Marks it used in the same statement, so a token
 * can never be redeemed twice, even by two requests at the same moment.
 * Returns the customer id, or null.
 */
export async function redeemCustomerLoginToken(
  token: string,
  tenantId: string
): Promise<string | null> {
  if (!token || token.length > 200 || !tenantId) return null;
  const tokenHash = hashCustomerToken(token);
  const row = await prisma.customerLoginToken.findUnique({
    where: { tokenHash },
    select: {
      id: true,
      customerId: true,
      customer: { select: { tenantId: true, status: true } },
    },
  });
  if (!row || row.customer.tenantId !== tenantId) return null;
  if (row.customer.status !== "active") return null;
  const used = await prisma.customerLoginToken.updateMany({
    where: { id: row.id, usedAt: null, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });
  return used.count === 1 ? row.customerId : null;
}

/** Starts a session; returns the plain token for the cookie. */
export async function createCustomerSession(opts: {
  customerId: string;
  ip?: string | null;
  userAgent?: string | null;
}): Promise<string> {
  const token = newToken();
  await prisma.$transaction([
    prisma.customerSession.create({
      data: {
        customerId: opts.customerId,
        tokenHash: hashCustomerToken(token),
        ipAddress: opts.ip ?? null,
        userAgent: opts.userAgent?.slice(0, 300) ?? null,
        expiresAt: new Date(
          Date.now() + CUSTOMER_SESSION_DAYS * 24 * 60 * 60 * 1000
        ),
      },
    }),
    prisma.customer.update({
      where: { id: opts.customerId },
      data: { lastLoginAt: new Date() },
    }),
  ]);
  return token;
}

export interface CustomerContext {
  sessionId: string;
  customer: {
    id: string;
    tenantId: string;
    email: string;
    name: string | null;
    orgId: string | null;
    locale: string | null;
  };
  org: { id: string; name: string } | null;
}

/**
 * The signed-in customer of this request, or null: valid cookie, session
 * not expired, customer active, customer belongs to the tenant of the
 * domain, and the studio has customer accounts switched on.
 */
export async function loadCustomer(
  req: FastifyRequest
): Promise<CustomerContext | null> {
  const token = req.cookies?.[CUSTOMER_COOKIE];
  if (!token || token.length > 200 || !req.tenantId) return null;
  const session = await prisma.customerSession.findUnique({
    where: { tokenHash: hashCustomerToken(token) },
    select: {
      id: true,
      expiresAt: true,
      customer: {
        select: {
          id: true,
          tenantId: true,
          email: true,
          name: true,
          orgId: true,
          locale: true,
          status: true,
          org: { select: { id: true, name: true } },
          tenant: {
            select: { customerAccountsEnabled: true, status: true },
          },
        },
      },
    },
  });
  if (!session || session.expiresAt <= new Date()) return null;
  const c = session.customer;
  if (c.tenantId !== req.tenantId || c.status !== "active") return null;
  if (!c.tenant.customerAccountsEnabled) return null;
  if (!isTenantPubliclyVisible(c.tenant.status)) return null;
  if (await isStudioArchived(c.tenantId)) return null;
  return {
    sessionId: session.id,
    customer: {
      id: c.id,
      tenantId: c.tenantId,
      email: c.email,
      name: c.name,
      orgId: c.orgId,
      locale: c.locale,
    },
    org: c.org,
  };
}

/** Deletes a session by its plain token (logout). */
export async function deleteCustomerSession(token: string): Promise<void> {
  if (!token || token.length > 200) return;
  await prisma.customerSession.deleteMany({
    where: { tokenHash: hashCustomerToken(token) },
  });
}

/** Ends every session of a customer (deactivated, deleted). */
export async function deleteAllCustomerSessions(customerId: string): Promise<void> {
  await prisma.customerSession.deleteMany({ where: { customerId } });
}

/** Grant filter: what is assigned to this customer directly or to their
 *  company. */
export function customerGrantWhere(c: CustomerContext["customer"]) {
  return {
    tenantId: c.tenantId,
    OR: [
      { customerId: c.id },
      ...(c.orgId ? [{ orgId: c.orgId }] : []),
    ],
  };
}

/** Whether a page is assigned to this signed-in customer. */
export async function customerCanSeePage(
  ctx: CustomerContext | null,
  landingPageId: string
): Promise<boolean> {
  if (!ctx) return false;
  const n = await prisma.customerGrant.count({
    where: { ...customerGrantWhere(ctx.customer), landingPageId },
  });
  return n > 0;
}

// ---------------------------------------------------------------------------
// Galleries (#100, part 2)
// ---------------------------------------------------------------------------

/** Only accesses whose link has not expired count: an expired link is an
 *  expired link, whether opened by token or through the portal. */
function liveAccessWhere(galleryId?: string) {
  return {
    ...(galleryId ? { galleryId } : {}),
    OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }],
  };
}

export interface CustomerGalleryAccess {
  customerId: string;
  accessId: string;
  passwordHash: string | null;
}

type AccessGrantRow = {
  customerId: string | null;
  viaFolderGrantId?: string | null;
  galleryAccess: { id: string; createdAt: Date } | null;
};

/**
 * Picks the access a signed-in customer opens a gallery with. Several can
 * match: an access assigned directly beats one created through a folder,
 * and the customer's own beats their company's, so a contact with a
 * personal selection never lands in the company's. Among equals the oldest
 * access wins, which keeps the choice stable.
 */
export function pickCustomerAccess<T extends AccessGrantRow>(grants: T[]): T | null {
  const rank = (g: T) => (g.viaFolderGrantId ? 2 : 0) + (g.customerId ? 0 : 1);
  const usable = grants.filter((g) => g.galleryAccess);
  usable.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.galleryAccess!.createdAt.getTime() - b.galleryAccess!.createdAt.getTime()
  );
  return usable[0] ?? null;
}

/**
 * Access grants of a customer for one gallery that are still valid: a grant
 * derived from a folder grant only counts while the gallery is still filed
 * below that folder (a gallery moved elsewhere leaves the customer's view).
 */
async function validAccessGrants(
  customer: CustomerContext["customer"],
  galleryId: string,
  galleryFolderId: string | null,
  extra: { galleryAccessId?: string } = {}
) {
  const grants = await prisma.customerGrant.findMany({
    where: {
      ...customerGrantWhere(customer),
      ...(extra.galleryAccessId ? { galleryAccessId: extra.galleryAccessId } : {}),
      galleryAccess: liveAccessWhere(galleryId),
    },
    select: {
      customerId: true,
      viaFolderGrantId: true,
      viaFolderGrant: { select: { folderId: true } },
      galleryAccess: {
        select: { id: true, createdAt: true, passwordHash: true },
      },
    },
  });
  if (!grants.some((g) => g.viaFolderGrantId)) return grants;
  const folders = await loadFolders(customer.tenantId);
  return grants.filter(
    (g) =>
      !g.viaFolderGrantId ||
      (!!g.viaFolderGrant?.folderId &&
        isInSubtree(folders, galleryFolderId, g.viaFolderGrant.folderId))
  );
}

/**
 * The access a signed-in customer has to this gallery, or null. Cheap when
 * nobody is signed in: without the customer cookie there is no query at all.
 *
 * Covered only by a folder grant and opened for the first time: a share is
 * created for the customer (or their company) with the rights of the folder
 * grant, and recorded as a grant derived from it. From then on it behaves
 * like any assigned share; the studio sees it in the gallery's Share tab.
 */
export async function customerGalleryAccess(
  req: FastifyRequest,
  gallery: { id: string; tenantId: string; folderId?: string | null }
): Promise<CustomerGalleryAccess | null> {
  if (!req.cookies?.[CUSTOMER_COOKIE]) return null;
  const ctx = await loadCustomer(req);
  if (!ctx || ctx.customer.tenantId !== gallery.tenantId) return null;

  const folderId =
    gallery.folderId !== undefined
      ? gallery.folderId
      : (
          await prisma.gallery.findUnique({
            where: { id: gallery.id },
            select: { folderId: true },
          })
        )?.folderId ?? null;

  const best = pickCustomerAccess(
    await validAccessGrants(ctx.customer, gallery.id, folderId)
  );
  if (best?.galleryAccess) {
    return {
      customerId: ctx.customer.id,
      accessId: best.galleryAccess.id,
      passwordHash: best.galleryAccess.passwordHash,
    };
  }

  if (!folderId) return null;
  const folderGrants = await folderGrantsFor(customerGrantWhere(ctx.customer));
  if (folderGrants.length === 0) return null;
  const folders = await loadFolders(ctx.customer.tenantId);
  const cover = coveringFolderGrant(folders, folderGrants, folderId);
  if (!cover) return null;

  const accessId = await ensureFolderAccess(ctx, cover, gallery.id);
  return { customerId: ctx.customer.id, accessId, passwordHash: null };
}

/**
 * Creates (once) the share a folder grant gives for one gallery. Serialised
 * per folder grant and gallery, so two tabs opening the gallery at the same
 * moment end up with one share, not two.
 */
async function ensureFolderAccess(
  ctx: CustomerContext,
  grant: FolderGrant,
  galleryId: string
): Promise<string> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cfg:${grant.id}:${galleryId}`}))`;
    const existing = await tx.customerGrant.findFirst({
      where: { viaFolderGrantId: grant.id, galleryAccess: { galleryId } },
      select: { galleryAccessId: true },
    });
    if (existing?.galleryAccessId) return existing.galleryAccessId;

    const label = grant.customerId
      ? ctx.customer.name || ctx.customer.email
      : ctx.org?.name ?? ctx.customer.email;
    const access = await tx.galleryAccess.create({
      data: {
        galleryId,
        token: generateAccessToken(),
        label: label.slice(0, 100),
        emails: grant.customerId ? [ctx.customer.email] : [],
        canDownload: grant.canDownload,
        canComment: grant.canComment,
        canSelect: grant.canSelect,
      },
      select: { id: true },
    });
    await tx.customerGrant.create({
      data: {
        tenantId: ctx.customer.tenantId,
        customerId: grant.customerId ? ctx.customer.id : null,
        orgId: grant.customerId ? null : ctx.customer.orgId,
        galleryAccessId: access.id,
        viaFolderGrantId: grant.id,
      },
    });
    return access.id;
  });
}

/**
 * Re-checks a gallery cookie that was issued through the portal: the same
 * customer is still signed in here and still has this access (directly, via
 * their company, or via a folder the gallery is still filed in). Taking the
 * access away, disabling the customer or signing out therefore closes the
 * gallery on the next request, not only when the 8-hour cookie runs out.
 */
export async function customerStillHasAccess(
  req: FastifyRequest,
  customerId: string,
  accessId: string
): Promise<boolean> {
  const ctx = await loadCustomer(req);
  if (!ctx || ctx.customer.id !== customerId) return false;
  const access = await prisma.galleryAccess.findUnique({
    where: { id: accessId },
    select: { galleryId: true, gallery: { select: { folderId: true, tenantId: true } } },
  });
  if (!access || access.gallery.tenantId !== ctx.customer.tenantId) return false;
  const grants = await validAccessGrants(
    ctx.customer,
    access.galleryId,
    access.gallery.folderId,
    { galleryAccessId: accessId }
  );
  return grants.length > 0;
}
