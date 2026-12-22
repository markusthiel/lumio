import Fastify, { type FastifyRequest } from "fastify";
import sensible from "@fastify/sensible";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Tenant-wide administration (billing, webhooks, audit log, studio
 * appearance) is for owners and admins only. A studio user with the
 * restricted role "member" must get 403 and must not trigger any side
 * effect (no Stripe call, no DB write, no read of the protected data).
 */

const h = vi.hoisted(() => ({
  tenantFindUnique: vi.fn(),
  tenantUpdate: vi.fn(),
  subFindUnique: vi.fn(),
  subUpdate: vi.fn(),
  subUpdateMany: vi.fn(),
  planFindUnique: vi.fn(),
  webhookFindMany: vi.fn(),
  webhookFindFirst: vi.fn(),
  webhookCreate: vi.fn(),
  webhookUpdate: vi.fn(),
  webhookDelete: vi.fn(),
  deliveryFindMany: vi.fn(),
  eventFindMany: vi.fn(),
  portalCreate: vi.fn(),
  stripeSubUpdate: vi.fn(),
  endTrialNow: vi.fn(),
  ensureStripeCustomer: vi.fn(),
  getTenantUsage: vi.fn(),
  sendTestDelivery: vi.fn(),
  presignPut: vi.fn(),
  deleteObject: vi.fn(),
  logEvent: vi.fn(),
  enqueue: vi.fn(),
}));

vi.mock("../db.js", () => ({
  prisma: {
    tenant: { findUnique: h.tenantFindUnique, update: h.tenantUpdate },
    billingSubscription: {
      findUnique: h.subFindUnique,
      update: h.subUpdate,
      updateMany: h.subUpdateMany,
    },
    billingPlan: { findUnique: h.planFindUnique },
    webhook: {
      findMany: h.webhookFindMany,
      findFirst: h.webhookFindFirst,
      create: h.webhookCreate,
      update: h.webhookUpdate,
      delete: h.webhookDelete,
    },
    webhookDelivery: { findMany: h.deliveryFindMany },
    event: { findMany: h.eventFindMany },
  },
}));
vi.mock("../config.js", () => ({
  config: {
    BILLING_ENABLED: true,
    NODE_ENV: "test",
    STRIPE_RETURN_URL_BASE: "https://studio.example.test",
  },
}));
vi.mock("../logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../services/stripe-client.js", () => ({
  isStripeEnabled: () => true,
  getStripe: () => ({
    billingPortal: { sessions: { create: h.portalCreate } },
    subscriptions: { update: h.stripeSubUpdate },
  }),
}));
vi.mock("../services/stripe-service.js", () => ({
  endTrialNow: h.endTrialNow,
  ensureStripeCustomer: h.ensureStripeCustomer,
}));
vi.mock("../services/usage.js", () => ({ getTenantUsage: h.getTenantUsage }));
vi.mock("../services/queue.js", () => ({
  enqueue: h.enqueue,
  Queues: { FILE_PROCESSING: "file-processing", STRIPE: "stripe" },
}));
vi.mock("../services/audit.js", () => ({ logEvent: h.logEvent }));
vi.mock("../services/storage.js", () => ({
  presignPut: h.presignPut,
  presignGet: vi.fn(),
  deleteObject: h.deleteObject,
}));
// The webhook routes check the target's addresses; no real lookup here.
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "8.8.8.8", family: 4 }]),
}));
vi.mock("../services/webhooks.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/webhooks.js")>();
  return { ...actual, sendTestDelivery: h.sendTestDelivery };
});

import { registerBillingRoutes, registerMarketingOptOutRoutes } from "./billing.js";
import { registerWebhookRoutes } from "./webhooks.js";
import { registerAuditRoutes } from "./audit.js";
import { registerAppearanceRoutes } from "./appearance.js";
import { SUPPORTED_EVENTS } from "../services/webhooks.js";

type Role = "owner" | "admin" | "member";
const TENANT = "11111111-1111-4111-8111-111111111111";
const WH = "22222222-2222-4222-8222-222222222222";

let role: Role = "member";

/** Mirrors the request decorators of plugins/auth.ts. */
async function buildApp() {
  const app = Fastify();
  await app.register(sensible);
  app.decorateRequest("tenantId", "");
  app.decorateRequest("requireAuth", function (this: FastifyRequest) {
    return { user: { id: "u1", role, tenantId: TENANT } } as never;
  });
  // Not an impersonation session: behaves like requireAuth.
  app.decorateRequest("requireNotImpersonated", function (this: FastifyRequest) {
    return this.requireAuth();
  });
  app.decorateRequest("requireOwner", function (this: FastifyRequest) {
    const s = this.requireAuth();
    if (s.user.role !== "owner" && s.user.role !== "admin") {
      throw app.httpErrors.forbidden("owner role required");
    }
    return s;
  });
  app.addHook("onRequest", async (req) => {
    req.tenantId = TENANT;
  });
  await registerBillingRoutes(app);
  await registerMarketingOptOutRoutes(app);
  await registerWebhookRoutes(app);
  await registerAuditRoutes(app);
  await registerAppearanceRoutes(app);
  await app.ready();
  return app;
}

const appearanceRow = {
  studioAccentColor: null,
  studioTheme: "dark",
  loginAccentColor: null,
  loginGreeting: null,
  loginLayout: null,
  loginOverlayColor: null,
  loginOverlayBlur: null,
  mailLogoPosition: null,
  mailHeaderStyle: null,
};

beforeEach(() => {
  for (const fn of Object.values(h)) fn.mockReset();
  h.tenantFindUnique.mockResolvedValue({
    stripeCustomerId: "cus_1",
    customDomain: null,
    ...appearanceRow,
  });
  h.tenantUpdate.mockResolvedValue(appearanceRow);
  h.subFindUnique.mockResolvedValue({
    stripeSubscriptionId: "sub_1",
    cancelAtPeriodEnd: true,
  });
  h.subUpdate.mockResolvedValue({});
  h.subUpdateMany.mockResolvedValue({ count: 1 });
  h.planFindUnique.mockResolvedValue(null);
  h.portalCreate.mockResolvedValue({ url: "https://billing.stripe.test/p" });
  h.stripeSubUpdate.mockResolvedValue({});
  h.endTrialNow.mockResolvedValue({ ok: true, status: "active" });
  h.webhookFindMany.mockResolvedValue([]);
  h.webhookFindFirst.mockResolvedValue({
    id: WH,
    tenantId: TENANT,
    url: "https://hook.example.test",
    secret: "s",
  });
  h.webhookCreate.mockResolvedValue({ id: WH });
  h.webhookUpdate.mockResolvedValue({ id: WH });
  h.webhookDelete.mockResolvedValue({});
  h.deliveryFindMany.mockResolvedValue([]);
  h.eventFindMany.mockResolvedValue([]);
  h.sendTestDelivery.mockResolvedValue({ ok: true });
  h.presignPut.mockResolvedValue("https://s3.example.test/put");
  h.deleteObject.mockResolvedValue(undefined);
  h.logEvent.mockResolvedValue(undefined);
  h.enqueue.mockResolvedValue(undefined);
});

interface Case {
  name: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  payload?: unknown;
  /** Mocks that must stay untouched when a member calls the route. */
  sideEffects: Array<ReturnType<typeof vi.fn>>;
}

const RESTRICTED: Case[] = [
  {
    name: "POST /billing/portal",
    method: "POST",
    url: "/billing/portal",
    payload: {},
    sideEffects: [h.tenantFindUnique, h.portalCreate],
  },
  {
    name: "POST /billing/subscription",
    method: "POST",
    url: "/billing/subscription",
    payload: { plan: "studio", interval: "monthly" },
    sideEffects: [h.planFindUnique, h.ensureStripeCustomer],
  },
  {
    name: "POST /billing/subscription/end-trial",
    method: "POST",
    url: "/billing/subscription/end-trial",
    sideEffects: [h.endTrialNow],
  },
  {
    name: "POST /billing/subscription/reactivate",
    method: "POST",
    url: "/billing/subscription/reactivate",
    sideEffects: [h.subFindUnique, h.stripeSubUpdate, h.subUpdate],
  },
  {
    name: "PATCH /billing/marketing-emails",
    method: "PATCH",
    url: "/billing/marketing-emails",
    payload: { enabled: false },
    sideEffects: [h.subUpdateMany],
  },
  {
    name: "GET /webhooks",
    method: "GET",
    url: "/webhooks",
    sideEffects: [h.webhookFindMany],
  },
  {
    name: "POST /webhooks",
    method: "POST",
    url: "/webhooks",
    payload: {
      label: "x",
      url: "https://attacker.example.test",
      events: [SUPPORTED_EVENTS[0]],
    },
    sideEffects: [h.webhookCreate],
  },
  {
    name: "GET /webhooks/:id",
    method: "GET",
    url: `/webhooks/${WH}`,
    sideEffects: [h.webhookFindFirst],
  },
  {
    name: "PATCH /webhooks/:id",
    method: "PATCH",
    url: `/webhooks/${WH}`,
    payload: { url: "https://attacker.example.test" },
    sideEffects: [h.webhookFindFirst, h.webhookUpdate],
  },
  {
    name: "DELETE /webhooks/:id",
    method: "DELETE",
    url: `/webhooks/${WH}`,
    sideEffects: [h.webhookFindFirst, h.webhookDelete],
  },
  {
    name: "POST /webhooks/:id/test",
    method: "POST",
    url: `/webhooks/${WH}/test`,
    sideEffects: [h.webhookFindFirst, h.sendTestDelivery],
  },
  {
    name: "GET /webhooks/:id/deliveries",
    method: "GET",
    url: `/webhooks/${WH}/deliveries`,
    sideEffects: [h.webhookFindFirst, h.deliveryFindMany],
  },
  {
    name: "GET /events",
    method: "GET",
    url: "/events",
    sideEffects: [h.eventFindMany],
  },
  {
    name: "PUT /studio/appearance",
    method: "PUT",
    url: "/studio/appearance",
    payload: { loginGreeting: "hi" },
    sideEffects: [h.tenantUpdate],
  },
  {
    name: "POST /studio/appearance/assets",
    method: "POST",
    url: "/studio/appearance/assets",
    payload: {
      kind: "studioLogo",
      contentType: "image/png",
      sizeBytes: 1000,
      filename: "logo.png",
    },
    sideEffects: [h.presignPut],
  },
  {
    name: "POST /studio/appearance/assets/complete",
    method: "POST",
    url: "/studio/appearance/assets/complete",
    payload: { kind: "studioLogo", key: `t/${TENANT}/appearance/studioLogo.png` },
    sideEffects: [h.tenantFindUnique, h.tenantUpdate, h.deleteObject],
  },
  {
    name: "DELETE /studio/appearance/assets/:kind",
    method: "DELETE",
    url: "/studio/appearance/assets/studioLogo",
    sideEffects: [h.tenantFindUnique, h.tenantUpdate, h.deleteObject],
  },
];

describe("owner-or-admin routes reject members", () => {
  for (const c of RESTRICTED) {
    it(`${c.name}: member gets 403 and nothing happens`, async () => {
      role = "member";
      const app = await buildApp();
      const res = await app.inject({
        method: c.method,
        url: c.url,
        payload: c.payload as never,
      });
      expect(res.statusCode).toBe(403);
      for (const fn of c.sideEffects) expect(fn).not.toHaveBeenCalled();
    });
  }
});

describe("owner-or-admin routes still serve admins and owners", () => {
  for (const r of ["admin", "owner"] as const) {
    for (const c of RESTRICTED) {
      it(`${c.name}: ${r} passes the role check`, async () => {
        role = r;
        const app = await buildApp();
        const res = await app.inject({
          method: c.method,
          url: c.url,
          payload: c.payload as never,
        });
        expect(res.statusCode).not.toBe(403);
        // The first listed side effect is the route's first protected step.
        expect(c.sideEffects[0]).toHaveBeenCalled();
      });
    }
  }
});

describe("read routes the studio shell needs stay open for members", () => {
  it("GET /billing/subscription (subscription banner)", async () => {
    role = "member";
    h.subFindUnique.mockResolvedValue(null);
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/billing/subscription" });
    expect(res.statusCode).not.toBe(403);
    expect(h.subFindUnique).toHaveBeenCalled();
  });

  it("GET /studio/appearance", async () => {
    role = "member";
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/studio/appearance" });
    expect(res.statusCode).not.toBe(403);
    expect(h.tenantFindUnique).toHaveBeenCalled();
  });
});
