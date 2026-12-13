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
import { deleteAllCustomerSessions } from "../services/customer-auth.js";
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
const grantSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    orgId: z.string().uuid().optional(),
    landingPageId: z.string().uuid(),
  })
  .refine((b) => !!b.customerId !== !!b.orgId, {
    message: "exactly one of customerId or orgId",
  });

const GRANT_SELECT = {
  id: true,
  customerId: true,
  orgId: true,
  landingPage: { select: { id: true, slug: true, title: true } },
  createdAt: true,
} satisfies Prisma.CustomerGrantSelect;

function mailConfigured(): boolean {
  return !!config.SMTP_HOST;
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
      portalUrl: `${tenantPublicOrigin(tenant)}/c`,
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
      prisma.customerGrant.findMany({
        where: { tenantId: req.tenantId, landingPageId: { not: null } },
        orderBy: { createdAt: "asc" },
        select: GRANT_SELECT,
      }),
    ]);
    return { orgs, customers, grants };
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
  app.get<{ Querystring: { landingPageId?: string } }>(
    "/customer-grants",
    async (req, reply) => {
      req.requireOwner();
      const pageId = z.string().uuid().safeParse(req.query.landingPageId);
      if (!pageId.success) return reply.status(400).send({ error: "landingPageId required" });
      const grants = await prisma.customerGrant.findMany({
        where: { tenantId: req.tenantId, landingPageId: pageId.data },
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
    const s = req.requireOwner();
    const body = grantSchema.parse(req.body);
    const [page, subjectOk] = await Promise.all([
      prisma.landingPage.count({
        where: { id: body.landingPageId, tenantId: req.tenantId },
      }),
      body.customerId
        ? prisma.customer.count({ where: { id: body.customerId, tenantId: req.tenantId } })
        : prisma.customerOrg.count({ where: { id: body.orgId, tenantId: req.tenantId } }),
    ]);
    if (page !== 1) return reply.status(400).send({ error: "page_not_found" });
    if (subjectOk !== 1) return reply.status(400).send({ error: "subject_not_found" });
    let grant;
    try {
      grant = await prisma.customerGrant.create({
        data: {
          tenantId: req.tenantId,
          customerId: body.customerId ?? null,
          orgId: body.orgId ?? null,
          landingPageId: body.landingPageId,
        },
        select: GRANT_SELECT,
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
      payload: { landingPageId: body.landingPageId },
    });
    return reply.status(201).send({ grant });
  });

  app.delete<{ Params: { id: string } }>("/customer-grants/:id", async (req, reply) => {
    const s = req.requireOwner();
    const res = await prisma.customerGrant.deleteMany({
      where: { id: req.params.id, tenantId: req.tenantId },
    });
    if (res.count === 0) return reply.status(404).send({ error: "not_found" });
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
