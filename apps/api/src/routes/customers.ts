/**
 * Lumio API — customer accounts, studio side (#100)
 *
 * Owner and admin manage the studio's customers: companies, contacts, what
 * each of them sees, invitations. All routes are scoped to the session's
 * tenant.
 *
 *   GET    /customers/settings         — switch, mail status, plan
 *   PATCH  /customers/settings         — { enabled }
 *   GET    /customers                  — companies, contacts, grants
 *   POST   /customer-orgs              — create a company
 *   PATCH  /customer-orgs/:id          — rename / note
 *   DELETE /customer-orgs/:id          — delete (contacts stay, as single customers)
 *   POST   /customers                  — create a contact (optionally invite)
 *   PATCH  /customers/:id              — name, company, status
 *   DELETE /customers/:id              — delete contact, sessions, grants
 *   POST   /customers/:id/invite       — send a sign-in link (7 days)
 *   GET    /customer-grants?landingPageId=… — who sees a page
 *   POST   /customer-grants            — assign a page
 *   DELETE /customer-grants/:id        — remove an assignment
 */
import type { FastifyInstance } from "fastify";
import { Prisma } from "@prisma/client";
import { z } from "zod";

import { config } from "../config.js";
import { prisma } from "../db.js";
import { logEvent } from "../services/audit.js";
import { checkFeatureAvailable } from "../services/usage.js";
import { getTenantUsage } from "../services/usage.js";
import {
  customerAccountsAvailable,
  deleteAllCustomerSessions,
} from "../services/customer-auth.js";
import { galleryAccessWhere } from "../lib/gallery-access.js";
import { generateAccessToken } from "../services/ids.js";
import type { SessionContext } from "../services/auth.js";
import { sendCustomerLoginLink } from "./customer-portal.js";
import { tenantPublicOrigin } from "../services/tenant.js";

const settingsSchema = z.object({ enabled: z.boolean() });
const orgSchema = z.object({
  name: z.string().trim().min(1).max(160),
  note: z.string().trim().max(2000).nullable().optional(),
});
const orgPatchSchema = orgSchema.partial();
const customerSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(255),
  name: z.string().trim().max(160).nullable().optional(),
  orgId: z.string().uuid().nullable().optional(),
  invite: z.boolean().optional(),
});
const customerPatchSchema = z.object({
  name: z.string().trim().max(160).nullable().optional(),
  orgId: z.string().uuid().nullable().optional(),
  status: z.enum(["active", "disabled"]).optional(),
});
// What is granted: a page, an existing gallery access, or a new access of a
// gallery (galleryId) created on the spot, named after the customer/company.
const grantSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    orgId: z.string().uuid().optional(),
    landingPageId: z.string().uuid().optional(),
    galleryAccessId: z.string().uuid().optional(),
    galleryId: z.string().uuid().optional(),
    folderId: z.string().uuid().optional(),
    // Rights for the shares a folder grant creates (folder grants only).
    canDownload: z.boolean().optional(),
    canComment: z.boolean().optional(),
    canSelect: z.boolean().optional(),
  })
  .refine((b) => !!b.customerId !== !!b.orgId, {
    message: "exactly one of customerId or orgId",
  })
  .refine(
    (b) =>
      [b.landingPageId, b.galleryAccessId, b.galleryId, b.folderId].filter(Boolean).length === 1,
    { message: "exactly one of landingPageId, galleryAccessId, galleryId or folderId" }
  );

const grantRightsSchema = z.object({
  canDownload: z.boolean().optional(),
  canComment: z.boolean().optional(),
  canSelect: z.boolean().optional(),
});

const GRANT_SELECT = {
  id: true,
  customerId: true,
  orgId: true,
  landingPage: { select: { id: true, slug: true, title: true } },
  galleryAccess: {
    select: {
      id: true,
      label: true,
      gallery: { select: { id: true, slug: true, title: true } },
    },
  },
  folder: { select: { id: true, name: true } },
  canDownload: true,
  canComment: true,
  canSelect: true,
  // Share created by opening a gallery through this folder grant.
  viaFolderGrant: { select: { id: true, folder: { select: { id: true, name: true } } } },
  createdAt: true,
} satisfies Prisma.CustomerGrantSelect;

function mailConfigured(): boolean {
  return !!config.SMTP_HOST;
}

/** May this studio user manage the shares of this gallery? Owner always,
 *  others when they created it or it was shared with them. */
async function canManageGallery(
  req: { tenantId: string },
  s: SessionContext,
  galleryId: string
): Promise<boolean> {
  const n = await prisma.gallery.count({
    where: { id: galleryId, tenantId: req.tenantId, ...galleryAccessWhere(s) },
  });
  return n === 1;
}

export async function registerCustomerRoutes(app: FastifyInstance) {
  /** Plan gate, only in SaaS mode (self-hosters have everything). */
  async function planCheck(
    tenantId: string,
    feature: "customerAccounts" | "customerOrgs"
  ) {
    if (!config.BILLING_ENABLED) return { ok: true as const };
    return checkFeatureAvailable(tenantId, feature);
  }

  async function orgOfTenant(tenantId: string, orgId: string | null | undefined) {
    if (!orgId) return true;
    const n = await prisma.customerOrg.count({ where: { id: orgId, tenantId } });
    return n === 1;
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------
  app.get("/customers/settings", async (req) => {
    req.requireOwner();
    const tenant = await prisma.tenant.findUniqueOrThrow({
      where: { id: req.tenantId },
      select: { customerAccountsEnabled: true, slug: true, customDomain: true },
    });
    let plan = { customerAccounts: true, customerOrgs: true };
    if (config.BILLING_ENABLED) {
      const usage = await getTenantUsage(req.tenantId);
      plan = {
        customerAccounts: usage.plan.customerAccounts,
        customerOrgs: usage.plan.customerOrgs,
      };
    }
    return {
      enabled: tenant.customerAccountsEnabled,
      mailConfigured: mailConfigured(),
      plan,
      // Where customers sign in — the studio's public domain, which in SaaS
      // is not the domain the studio itself runs on.
      portalUrl: `${await tenantPublicOrigin(tenant)}/c`,
    };
  });

  app.patch("/customers/settings", async (req, reply) => {
    const s = req.requireOwner();
    const { enabled } = settingsSchema.parse(req.body);
    if (enabled) {
      const check = await planCheck(req.tenantId, "customerAccounts");
      if (!check.ok) return reply.status(402).send(check);
    }
    await prisma.tenant.update({
      where: { id: req.tenantId },
      data: { customerAccountsEnabled: enabled },
    });
    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: enabled ? "customers.enabled" : "customers.disabled",
      ipAddress: req.ip,
    });
    return { enabled };
  });

  // -------------------------------------------------------------------------
  // GET /customers
  // -------------------------------------------------------------------------
  app.get("/customers", async (req) => {
    req.requireOwner();
    const [orgs, customers, grants] = await Promise.all([
      prisma.customerOrg.findMany({
        where: { tenantId: req.tenantId },
        orderBy: { name: "asc" },
        select: { id: true, name: true, note: true, createdAt: true },
      }),
      prisma.customer.findMany({
        where: { tenantId: req.tenantId },
        orderBy: [{ name: "asc" }, { email: "asc" }],
        select: {
          id: true,
          email: true,
          name: true,
          orgId: true,
          status: true,
          lastLoginAt: true,
          createdAt: true,
        },
      }),
      // Shares created through a folder are part of the folder grant and
      // not listed on their own here.
      prisma.customerGrant.findMany({
        where: { tenantId: req.tenantId, viaFolderGrantId: null },
        orderBy: { createdAt: "asc" },
        select: GRANT_SELECT,
      }),
    ]);
    return { orgs, customers, grants };
  });

  // -------------------------------------------------------------------------
  // GET /customers/pick — who can be assigned, for the gallery share dialog
  // -------------------------------------------------------------------------
  // Members assign customers to their galleries too, so this short list is
  // open to every studio user (names and email addresses only). Empty while
  // customer accounts are off.
  app.get("/customers/pick", async (req) => {
    req.requireAuth();
    if (!(await customerAccountsAvailable(req.tenantId))) {
      return { enabled: false, orgs: [], customers: [] };
    }
    const [orgs, customers] = await Promise.all([
      prisma.customerOrg.findMany({
        where: { tenantId: req.tenantId },
        orderBy: { name: "asc" },
        select: { id: true, name: true },
      }),
      prisma.customer.findMany({
        where: { tenantId: req.tenantId, status: "active" },
        orderBy: [{ name: "asc" }, { email: "asc" }],
        select: { id: true, email: true, name: true, orgId: true },
      }),
    ]);
    return { enabled: true, orgs, customers };
  });

  // -------------------------------------------------------------------------
  // Companies
  // -------------------------------------------------------------------------
  app.post("/customer-orgs", async (req, reply) => {
    const s = req.requireOwner();
    const body = orgSchema.parse(req.body);
    const check = await planCheck(req.tenantId, "customerOrgs");
    if (!check.ok) return reply.status(402).send(check);
    const org = await prisma.customerOrg.create({
      data: { tenantId: req.tenantId, name: body.name, note: body.note ?? null },
      select: { id: true, name: true, note: true, createdAt: true },
    });
    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "customer_org.created",
      targetType: "customer_org",
      targetId: org.id,
      ipAddress: req.ip,
    });
    return reply.status(201).send({ org });
  });

  app.patch<{ Params: { id: string } }>("/customer-orgs/:id", async (req, reply) => {
    req.requireOwner();
    const body = orgPatchSchema.parse(req.body);
    const res = await prisma.customerOrg.updateMany({
      where: { id: req.params.id, tenantId: req.tenantId },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.note !== undefined ? { note: body.note } : {}),
      },
    });
    if (res.count === 0) return reply.status(404).send({ error: "not_found" });
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/customer-orgs/:id", async (req, reply) => {
    const s = req.requireOwner();
    const res = await prisma.customerOrg.deleteMany({
      where: { id: req.params.id, tenantId: req.tenantId },
    });
    if (res.count === 0) return reply.status(404).send({ error: "not_found" });
    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "customer_org.deleted",
      targetType: "customer_org",
      targetId: req.params.id,
      ipAddress: req.ip,
    });
    return reply.status(204).send();
  });

  // -------------------------------------------------------------------------
  // Contacts
  // -------------------------------------------------------------------------
  app.post("/customers", async (req, reply) => {
    const s = req.requireOwner();
    const body = customerSchema.parse(req.body);
    const check = await planCheck(req.tenantId, "customerAccounts");
    if (!check.ok) return reply.status(402).send(check);
    if (!(await orgOfTenant(req.tenantId, body.orgId))) {
      return reply.status(400).send({ error: "org_not_found" });
    }
    let customer;
    try {
      customer = await prisma.customer.create({
        data: {
          tenantId: req.tenantId,
          email: body.email,
          name: body.name || null,
          orgId: body.orgId ?? null,
        },
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === "P2002"
      ) {
        return reply.status(409).send({ error: "email_taken" });
      }
      throw err;
    }
    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "customer.created",
      targetType: "customer",
      targetId: customer.id,
      ipAddress: req.ip,
    });
    let invite: { sent: boolean; url?: string } | null = null;
    if (body.invite) {
      const r = await sendCustomerLoginLink({ customer, kind: "invite", ip: req.ip });
      // Without SMTP the studio gets the link to pass on itself.
      invite = r.sent ? { sent: true } : { sent: false, url: r.url };
    }
    return reply.status(201).send({
      customer: {
        id: customer.id,
        email: customer.email,
        name: customer.name,
        orgId: customer.orgId,
        status: customer.status,
        lastLoginAt: customer.lastLoginAt,
        createdAt: customer.createdAt,
      },
      invite,
    });
  });

  app.patch<{ Params: { id: string } }>("/customers/:id", async (req, reply) => {
    const s = req.requireOwner();
    const body = customerPatchSchema.parse(req.body);
    if (!(await orgOfTenant(req.tenantId, body.orgId))) {
      return reply.status(400).send({ error: "org_not_found" });
    }
    const res = await prisma.customer.updateMany({
      where: { id: req.params.id, tenantId: req.tenantId },
      data: {
        ...(body.name !== undefined ? { name: body.name || null } : {}),
        ...(body.orgId !== undefined ? { orgId: body.orgId } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
      },
    });
    if (res.count === 0) return reply.status(404).send({ error: "not_found" });
    if (body.status === "disabled") {
      // Deactivating signs the customer out right away.
      await deleteAllCustomerSessions(req.params.id);
    }
    if (body.status !== undefined) {
      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: s.user.id,
        action: body.status === "disabled" ? "customer.disabled" : "customer.enabled",
        targetType: "customer",
        targetId: req.params.id,
        ipAddress: req.ip,
      });
    }
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/customers/:id", async (req, reply) => {
    const s = req.requireOwner();
    // Sessions, tokens and grants go with the row (ON DELETE CASCADE).
    const res = await prisma.customer.deleteMany({
      where: { id: req.params.id, tenantId: req.tenantId },
    });
    if (res.count === 0) return reply.status(404).send({ error: "not_found" });
    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "customer.deleted",
      targetType: "customer",
      targetId: req.params.id,
      ipAddress: req.ip,
    });
    return reply.status(204).send();
  });

  app.post<{ Params: { id: string } }>(
    "/customers/:id/invite",
    { config: { rateLimit: { max: 20, timeWindow: "10 minutes" } } },
    async (req, reply) => {
      const s = req.requireOwner();
      const customer = await prisma.customer.findFirst({
        where: { id: req.params.id, tenantId: req.tenantId },
      });
      if (!customer) return reply.status(404).send({ error: "not_found" });
      if (customer.status !== "active") {
        return reply.status(409).send({ error: "customer_disabled" });
      }
      const r = await sendCustomerLoginLink({ customer, kind: "invite", ip: req.ip });
      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: s.user.id,
        action: "customer.invited",
        targetType: "customer",
        targetId: customer.id,
        ipAddress: req.ip,
        payload: { mailed: r.sent },
      });
      return r.sent ? { sent: true } : { sent: false, url: r.url };
    }
  );

  // -------------------------------------------------------------------------
  // Grants (pages)
  // -------------------------------------------------------------------------
  // Pages: owner/admin. Galleries: every studio user who may manage the
  // gallery's shares (galleryAccessWhere), like the share dialog itself.
  app.get<{ Querystring: { landingPageId?: string; galleryId?: string } }>(
    "/customer-grants",
    async (req, reply) => {
      const s = req.requireAuth();
      const pageId = z.string().uuid().safeParse(req.query.landingPageId);
      const galleryId = z.string().uuid().safeParse(req.query.galleryId);
      let where: Prisma.CustomerGrantWhereInput;
      if (pageId.success) {
        req.requireOwner();
        where = { tenantId: req.tenantId, landingPageId: pageId.data };
      } else if (galleryId.success) {
        if (!(await canManageGallery(req, s, galleryId.data))) {
          return reply.status(404).send({ error: "not_found" });
        }
        where = { tenantId: req.tenantId, galleryAccess: { galleryId: galleryId.data } };
      } else {
        return reply.status(400).send({ error: "landingPageId or galleryId required" });
      }
      const grants = await prisma.customerGrant.findMany({
        where,
        orderBy: { createdAt: "asc" },
        select: {
          ...GRANT_SELECT,
          customer: { select: { id: true, email: true, name: true } },
          org: { select: { id: true, name: true } },
        },
      });
      return { grants };
    }
  );

  app.post("/customer-grants", async (req, reply) => {
    const s = req.requireAuth();
    const body = grantSchema.parse(req.body);
    if (!(await customerAccountsAvailable(req.tenantId))) {
      return reply.status(409).send({ error: "customer_accounts_off" });
    }

    const subject = body.customerId
      ? await prisma.customer.findFirst({
          where: { id: body.customerId, tenantId: req.tenantId },
          select: { name: true, email: true },
        })
      : await prisma.customerOrg.findFirst({
          where: { id: body.orgId, tenantId: req.tenantId },
          select: { name: true },
        });
    if (!subject) return reply.status(400).send({ error: "subject_not_found" });

    let landingPageId: string | null = null;
    let galleryAccessId: string | null = null;
    let galleryId: string | null = null;
    let folderId: string | null = null;
    if (body.folderId) {
      // Folders are studio-wide and a member may not see all galleries in
      // one, so assigning folders is for owner and admin.
      req.requireOwner();
      const folder = await prisma.galleryFolder.count({
        where: { id: body.folderId, tenantId: req.tenantId },
      });
      if (folder !== 1) return reply.status(400).send({ error: "folder_not_found" });
      folderId = body.folderId;
    } else if (body.landingPageId) {
      req.requireOwner();
      const page = await prisma.landingPage.count({
        where: { id: body.landingPageId, tenantId: req.tenantId },
      });
      if (page !== 1) return reply.status(400).send({ error: "page_not_found" });
      landingPageId = body.landingPageId;
    } else if (body.galleryAccessId) {
      const access = await prisma.galleryAccess.findFirst({
        where: { id: body.galleryAccessId, gallery: { tenantId: req.tenantId } },
        select: { id: true, galleryId: true },
      });
      if (!access || !(await canManageGallery(req, s, access.galleryId))) {
        return reply.status(400).send({ error: "access_not_found" });
      }
      galleryAccessId = access.id;
      galleryId = access.galleryId;
    } else if (body.galleryId) {
      if (!(await canManageGallery(req, s, body.galleryId))) {
        return reply.status(400).send({ error: "gallery_not_found" });
      }
      galleryId = body.galleryId;
    }

    let grant;
    try {
      grant = await prisma.$transaction(async (tx) => {
        if (!landingPageId && !galleryAccessId && !folderId) {
          // A new access for this customer/company, with the defaults of
          // the share dialog. The customer's address goes on it, so the
          // studio can still send the classic invitation from there.
          const label = subject.name || ("email" in subject ? subject.email : "");
          const created = await tx.galleryAccess.create({
            data: {
              galleryId: galleryId!,
              token: generateAccessToken(),
              label: label.slice(0, 100),
              emails: "email" in subject && subject.email ? [subject.email] : [],
            },
            select: { id: true },
          });
          galleryAccessId = created.id;
        }
        return tx.customerGrant.create({
          data: {
            tenantId: req.tenantId,
            customerId: body.customerId ?? null,
            orgId: body.orgId ?? null,
            landingPageId,
            galleryAccessId,
            folderId,
            ...(folderId
              ? {
                  canDownload: body.canDownload ?? true,
                  canComment: body.canComment ?? true,
                  canSelect: body.canSelect ?? true,
                }
              : {}),
          },
          select: GRANT_SELECT,
        });
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === "P2002"
      ) {
        return reply.status(409).send({ error: "already_granted" });
      }
      throw err;
    }
    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "customer.grant_added",
      targetType: body.customerId ? "customer" : "customer_org",
      targetId: body.customerId ?? body.orgId,
      ipAddress: req.ip,
      payload: {
        landingPageId,
        galleryAccessId,
        folderId,
        ...(body.galleryId ? { newAccess: true, galleryId } : {}),
      },
    });
    return reply.status(201).send({ grant });
  });

  // Rights of a folder grant. They apply to shares created from now on;
  // shares already created keep theirs (adjust those in the Share tab).
  app.patch<{ Params: { id: string } }>("/customer-grants/:id", async (req, reply) => {
    const s = req.requireOwner();
    const body = grantRightsSchema.parse(req.body);
    const res = await prisma.customerGrant.updateMany({
      where: { id: req.params.id, tenantId: req.tenantId, folderId: { not: null } },
      data: body,
    });
    if (res.count === 0) return reply.status(404).send({ error: "not_found" });
    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "customer.grant_changed",
      targetId: req.params.id,
      ipAddress: req.ip,
      payload: body,
    });
    const grant = await prisma.customerGrant.findUnique({
      where: { id: req.params.id },
      select: GRANT_SELECT,
    });
    return { grant };
  });

  app.delete<{ Params: { id: string } }>("/customer-grants/:id", async (req, reply) => {
    const s = req.requireAuth();
    const grant = await prisma.customerGrant.findFirst({
      where: { id: req.params.id, tenantId: req.tenantId },
      select: { landingPageId: true, galleryAccess: { select: { galleryId: true } } },
    });
    if (!grant) return reply.status(404).send({ error: "not_found" });
    if (grant.galleryAccess) {
      if (!(await canManageGallery(req, s, grant.galleryAccess.galleryId))) {
        return reply.status(404).send({ error: "not_found" });
      }
    } else {
      req.requireOwner();
    }
    await prisma.customerGrant.delete({ where: { id: req.params.id } });
    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "customer.grant_removed",
      targetId: req.params.id,
      ipAddress: req.ip,
    });
    return reply.status(204).send();
  });
}
