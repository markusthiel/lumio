import Fastify from "fastify";
import sensible from "@fastify/sensible";
import cookie from "@fastify/cookie";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * While a super admin impersonates a studio user, nothing may be set up
 * that keeps sending studio data somewhere after the one-hour session:
 * creating or changing a webhook (new target URL, new events) and starting
 * an export (download links valid for days) answer 403
 * impersonation_not_allowed. Reading, listing, the test ping to the stored
 * URL and deleting stay available as support actions.
 */

const session = vi.hoisted(() => ({
  current: null as null | {
    user: Record<string, unknown>;
    session: Record<string, unknown>;
    isImpersonated: boolean;
  },
}));
const WEBHOOK = vi.hoisted(() => ({
  id: "w1",
  tenantId: "t1",
  label: "Hook",
  url: "https://hooks.example.com/x",
  secret: "s",
  events: ["gallery.created"],
  active: true,
  createdAt: new Date(0),
}));
const prisma = vi.hoisted(() => ({
  webhook: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  webhookDelivery: { findMany: vi.fn() },
  gallery: { findFirst: vi.fn() },
  tenantExport: { findMany: vi.fn(), findFirst: vi.fn(), delete: vi.fn() },
  tenant: { findUnique: vi.fn() },
}));
const createExport = vi.hoisted(() => vi.fn());
const sendTestDelivery = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({ prisma }));
vi.mock("../services/auth.js", () => ({
  validateSession: vi.fn(async () => session.current),
}));
vi.mock("../bootstrap.js", () => ({
  getDefaultTenantId: vi.fn().mockResolvedValue(""),
}));
vi.mock("../services/apiToken.js", () => ({
  validateApiToken: vi.fn().mockResolvedValue(null),
}));
vi.mock("../services/audit.js", () => ({ logEvent }));
vi.mock("../services/export-service.js", () => ({ createExport }));
vi.mock("../services/storage.js", () => ({ presignGet: vi.fn() }));
// The webhook routes check the target's addresses; no real lookup here.
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "8.8.8.8", family: 4 }]),
}));
vi.mock("../services/webhooks.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../services/webhooks.js")>();
  return { ...orig, sendTestDelivery };
});

import authPlugin from "../plugins/auth.js";
import { registerWebhookRoutes } from "./webhooks.js";
import { registerTenantExportRoutes } from "./exports.js";
import { SUPPORTED_EVENTS } from "../services/webhooks.js";

function sessionFor(isImpersonated: boolean) {
  return {
    user: { id: "u1", tenantId: "t1", role: "owner", name: "Owner", email: "o@x.de" },
    session: { id: "s1", tokenHash: "h" },
    isImpersonated,
  };
}

async function buildApp() {
  const app = Fastify();
  app.addHook("onRequest", async (req) => {
    req.headers.cookie = "lumio_session=test";
  });
  await app.register(sensible);
  await app.register(cookie);
  // Same response shape as the error handler in server.ts.
  app.setErrorHandler((err, _req, reply) => {
    const status = err.statusCode ?? 500;
    return reply.status(status).send({
      error: status >= 500 ? "internal_error" : err.name,
      message: err.message,
    });
  });
  await app.register(authPlugin);
  await registerWebhookRoutes(app);
  await registerTenantExportRoutes(app);
  await app.ready();
  return app;
}

const EVENT = SUPPORTED_EVENTS[0];

const guarded: Array<{
  name: string;
  method: "POST" | "PATCH";
  url: string;
  payload?: object;
  untouched: () => unknown[];
}> = [
  {
    name: "webhook create",
    method: "POST",
    url: "/webhooks",
    payload: { label: "Hook", url: "https://hooks.example.com/x", events: [EVENT] },
    untouched: () => [prisma.webhook.create],
  },
  {
    name: "webhook change",
    method: "PATCH",
    url: "/webhooks/w1",
    payload: { url: "https://elsewhere.example.com/y" },
    untouched: () => [prisma.webhook.update],
  },
  {
    name: "gallery export",
    method: "POST",
    url: "/exports/galleries/g1",
    untouched: () => [createExport],
  },
  {
    name: "export of all galleries",
    method: "POST",
    url: "/exports/tenant",
    untouched: () => [createExport],
  },
];

describe("impersonation guard: webhooks and exports", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.webhook.findMany.mockResolvedValue([]);
    prisma.webhook.findFirst.mockResolvedValue(WEBHOOK);
    prisma.webhook.create.mockResolvedValue(WEBHOOK);
    prisma.webhook.update.mockResolvedValue(WEBHOOK);
    prisma.webhook.delete.mockResolvedValue(WEBHOOK);
    prisma.webhookDelivery.findMany.mockResolvedValue([]);
    prisma.gallery.findFirst.mockResolvedValue({ id: "g1", title: "Wedding" });
    prisma.tenantExport.findMany.mockResolvedValue([]);
    prisma.tenantExport.findFirst.mockResolvedValue({ id: "e1", items: [] });
    prisma.tenantExport.delete.mockResolvedValue({});
    prisma.tenant.findUnique.mockResolvedValue({ id: "t1", status: "active" });
    createExport.mockResolvedValue({ exportId: "e1", itemCount: 1 });
    sendTestDelivery.mockResolvedValue({ ok: true });
  });

  for (const route of guarded) {
    it(`refuses ${route.name} while impersonating`, async () => {
      session.current = sessionFor(true);
      const app = await buildApp();
      const res = await app.inject({ method: route.method, url: route.url, payload: route.payload });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe("impersonation_not_allowed");
      for (const fn of route.untouched()) expect(fn).not.toHaveBeenCalled();
      expect(logEvent).not.toHaveBeenCalled();
      await app.close();
    });

    it(`allows ${route.name} for the user's own session`, async () => {
      session.current = sessionFor(false);
      const app = await buildApp();
      const res = await app.inject({ method: route.method, url: route.url, payload: route.payload });
      expect(res.statusCode).toBeLessThan(400);
      await app.close();
    });
  }

  describe("support actions stay available while impersonating", () => {
    beforeEach(() => {
      session.current = sessionFor(true);
    });

    it("lists and reads webhooks and their deliveries", async () => {
      const app = await buildApp();
      expect((await app.inject({ method: "GET", url: "/webhooks" })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/webhooks/w1" })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/webhooks/w1/deliveries" })).statusCode).toBe(200);
      await app.close();
    });

    it("sends the test ping to the stored URL", async () => {
      const app = await buildApp();
      const res = await app.inject({ method: "POST", url: "/webhooks/w1/test" });
      expect(res.statusCode).toBe(200);
      expect(sendTestDelivery).toHaveBeenCalledWith(
        expect.objectContaining({ url: WEBHOOK.url })
      );
      await app.close();
    });

    it("deletes a webhook", async () => {
      const app = await buildApp();
      const res = await app.inject({ method: "DELETE", url: "/webhooks/w1" });
      expect(res.statusCode).toBe(204);
      await app.close();
    });

    it("lists, reads and deletes exports", async () => {
      const app = await buildApp();
      expect((await app.inject({ method: "GET", url: "/exports" })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/exports/e1" })).statusCode).toBe(200);
      expect((await app.inject({ method: "DELETE", url: "/exports/e1" })).statusCode).toBe(204);
      await app.close();
    });
  });
});
