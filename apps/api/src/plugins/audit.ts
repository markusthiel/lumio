/**
 * Lumio API — audit log for all requests that change something.
 *
 * Two jobs, see services/audit-context.ts and services/audit-routes.ts:
 * every event of a request says whether a super admin or an API token acted
 * for the user, and successful requests whose route does not log itself get
 * an event from the table.
 *
 * Data protection: of what was sent only the names of the fields are stored,
 * never values, because a field may hold a password, a message or the name of
 * a client (exception: AuditRule.keepName). Of visitors neither those nor the
 * IP address.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";

import { prisma } from "../db.js";
import { loadVisitor } from "../routes/galleries.js";
import { auditContext, type AuditContext } from "../services/audit-context.js";
import { AUDIT_ROUTES, type AuditRule } from "../services/audit-routes.js";
import { logEvent, type AuditLogInput } from "../services/audit.js";

declare module "fastify" {
  interface FastifyRequest {
    audit: AuditContext | null;
  }
}

const THROTTLE_MS = 15 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What may be stored about the body of a request. */
export function describeBody(body: unknown, keepName = false): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return {};
  const b = body as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const fields = Object.keys(b)
    .filter((k) => k.length <= 60 && b[k] !== undefined)
    .slice(0, 40);
  if (fields.length > 0) out.fields = fields;
  if (keepName && typeof b.name === "string" && b.name) out.name = b.name.slice(0, 120);
  for (const key of ["fileIds", "files", "ids", "order"]) {
    const value = b[key];
    if (Array.isArray(value)) {
      out.count = value.length;
      break;
    }
  }
  if (typeof b.galleryId === "string" && UUID.test(b.galleryId)) out.galleryId = b.galleryId;
  return out;
}

async function whoAndWhat(
  req: FastifyRequest,
  path: string,
  rule: AuditRule
): Promise<Omit<AuditLogInput, "action"> | null> {
  const params = (req.params ?? {}) as Record<string, string>;
  const payload = describeBody(req.body, rule.keepName);

  if (path.startsWith("/g/:slug/")) {
    // Anyone can send these, with any field names.
    delete payload.fields;
    const visitor = await loadVisitor(req as Parameters<typeof loadVisitor>[0]);
    if (!visitor) return null;
    const gallery = await prisma.gallery.findUnique({
      where: { id: visitor.galleryId },
      select: { tenantId: true },
    });
    if (!gallery) return null;
    if (params.fileId) payload.fileId = params.fileId;
    return {
      tenantId: gallery.tenantId,
      actorType: "access",
      actorId: visitor.accessId,
      targetType: "gallery",
      targetId: visitor.galleryId,
      payload,
    };
  }

  if (path.startsWith("/u/:token/")) {
    delete payload.fields;
    const link = await prisma.uploadLink.findUnique({
      where: { token: params.token },
      select: { id: true, galleryId: true, gallery: { select: { tenantId: true } } },
    });
    if (!link) return null;
    return {
      tenantId: link.gallery.tenantId,
      actorType: "access",
      actorId: null,
      targetType: "upload_link",
      targetId: link.id,
      payload: { ...payload, galleryId: link.galleryId },
    };
  }

  const [targetType, param] = rule.target ?? [];
  let targetId = param ? (params[param] ?? null) : null;
  if (path.startsWith("/galleries/:id/") && targetType !== "gallery") {
    payload.galleryId = params.id;
  }
  if (path.startsWith("/galleries/:id/") && params.fileId) payload.fileId = params.fileId;

  if (path.startsWith("/super/")) {
    if (!req.superAdmin) return null;
    return {
      tenantId: null,
      actorType: "super_admin",
      actorId: req.superAdmin.admin.id,
      targetType,
      targetId,
      payload,
    };
  }

  if (!req.session) return null;
  const { user } = req.session;
  if (!targetId && targetType === "user") targetId = user.id;
  if (!targetId && targetType === "tenant") targetId = user.tenantId;
  if (!targetId && targetType === "gallery") targetId = (payload.galleryId as string) ?? null;
  return {
    tenantId: user.tenantId,
    actorType: "user",
    actorId: user.id,
    targetType,
    targetId,
    payload,
  };
}

async function loggedRecently(event: AuditLogInput): Promise<boolean> {
  const recent = await prisma.event.findFirst({
    where: {
      tenantId: event.tenantId,
      action: event.action,
      actorType: event.actorType,
      actorId: event.actorId ?? null,
      targetId: event.targetId ?? null,
      createdAt: { gt: new Date(Date.now() - THROTTLE_MS) },
    },
    select: { id: true },
  });
  return recent !== null;
}

async function logRequest(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!req.audit || req.audit.logged || reply.statusCode >= 400) return;
  const path = req.routeOptions.url?.replace(/^\/api\/v1(?=\/)/, "") ?? "";
  const rule = AUDIT_ROUTES[`${req.method} ${path}`];
  if (!rule) return;
  const details = await whoAndWhat(req, path, rule);
  if (!details) return;
  const event = {
    ...details,
    action: rule.action,
    ipAddress: details.actorType === "access" ? null : req.ip,
  };
  if (rule.throttle) {
    // The event stands for everything in the next 15 minutes.
    delete event.payload?.count;
    if (await loggedRecently(event)) return;
  }
  await auditContext.run(req.audit, () => logEvent(event));
}

async function plugin(app: FastifyInstance) {
  app.decorateRequest("audit", null);

  // After the auth plugins, which set the session.
  app.addHook("preHandler", (req, _reply, done) => {
    req.audit = {
      logged: false,
      impersonatedBy: req.session?.session.impersonatedBySuperAdminId ?? null,
      // Requests with a token have no row in the sessions table, see plugins/auth.ts.
      apiToken: req.session?.session.tokenHash === "",
    };
    auditContext.run(req.audit, done);
  });

  // The answer is out already, so nobody waits for this.
  app.addHook("onResponse", async (req, reply) => {
    try {
      await logRequest(req, reply);
    } catch (err) {
      req.log.warn({ err }, "audit: request not logged");
    }
  });
}

export default fp(plugin, {
  name: "lumio-audit",
  dependencies: ["lumio-auth", "lumio-super-admin"],
});
