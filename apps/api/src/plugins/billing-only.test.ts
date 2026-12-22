import { readdirSync } from "node:fs";
import Fastify, { type FastifyInstance } from "fastify";
import sensible from "@fastify/sensible";
import cookie from "@fastify/cookie";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The owner of a studio that billing suspended has a session that reaches the
 * billing page and nothing else. Every route in src/routes is registered here
 * and called, so a route added later is covered without touching this file:
 * it has to answer 403 unless somebody lists it on purpose.
 *
 * The real auth plugin and session check run; only the database is stubbed.
 */

vi.hoisted(() => {
  process.env.BILLING_ENABLED = "true";
  process.env.STRIPE_SECRET_KEY = "sk_test_x";
});

const TENANT = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";
const db = vi.hoisted(() => ({
  status: "suspended",
  billingSuspendedAt: new Date() as Date | null,
  role: "owner",
  impersonatedBy: null as string | null,
}));

vi.mock("../db.js", () => {
  const user = () => ({
    id: "u1",
    tenantId: "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b",
    role: db.role,
    status: "active",
    email: "o@example.com",
    tenant: { status: db.status, billingSuspendedAt: db.billingSuspendedAt },
  });
  return {
    prisma: {
      session: {
        findUnique: async () => ({
          id: "s1",
          expiresAt: new Date(Date.now() + 60_000),
          impersonatedBySuperAdminId: db.impersonatedBy,
          user: user(),
        }),
      },
      apiToken: {
        findUnique: async () => ({ id: "tok", userId: "u1", expiresAt: null }),
        update: async () => ({}),
      },
      user: { findUnique: async () => user() },
      tenant: { findUnique: async () => null, findFirst: async () => null },
    },
  };
});

import authPlugin, { resolveSession, type Credentials } from "./auth.js";
/** Reached with the session of the suspended owner. */
const BILLING_PAGE = [
  "GET /api/v1/auth/me",
  "POST /api/v1/auth/logout",
  "GET /api/v1/billing/plans",
  "GET /api/v1/billing/usage",
  "GET /api/v1/billing/subscription",
  "POST /api/v1/billing/subscription",
  "POST /api/v1/billing/portal",
];

/** Work without any sign-in; the session is set aside, as it was before. */
const NO_SESSION_NEEDED = [
  "POST /api/v1/auth/login",
  "POST /api/v1/auth/login/totp",
  "POST /api/v1/auth/webauthn/login/start",
  "POST /api/v1/auth/webauthn/login/finish",
  "POST /api/v1/auth/checkout-login",
  "POST /api/v1/auth/impersonate-redeem",
  "GET /api/v1/auth/setup-password/check",
  "POST /api/v1/auth/setup-password",
  "POST /api/v1/auth/forgot-password",
  "GET /api/v1/auth/reset-password/check",
  "POST /api/v1/auth/reset-password",
  "GET /api/v1/auth/confirm-email",
  "GET /api/v1/auth/tenant-context",
  "GET /api/v1/instance",
  "GET /api/v1/meta",
  "GET /api/v1/announcements/active",
  "GET /api/v1/broadcasts/unsubscribe",
  "GET /api/v1/billing/unsubscribe-marketing",
  "POST /api/v1/csp-report",
];
const VISITOR_ROUTE = /^\/api\/v1\/(super|g|p|c|e|u|signup|public)(\/|$)/;

/** Registered without /api/v1 in server.ts. */
const OUTSIDE_API_PREFIX = ["health.ts", "tls-ask.ts", "ws.ts"];

interface Route { method: string; url: string }
const routes: Route[] = [];
/** What the handler would have seen, or null if it was never reached. */
let seen: { tenantId: string; billingOnly: boolean | null } | null = null;
let app: FastifyInstance;

beforeAll(async () => {
  app = Fastify();
  await app.register(sensible);
  await app.register(cookie);
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) routes.push({ method, url: route.url });
  });
  await app.register(authPlugin);
  // Runs after the auth plugin and instead of the handlers.
  app.addHook("preHandler", async (req, reply) => {
    seen = {
      tenantId: req.session ? req.session.user.tenantId : "",
      billingOnly: req.session ? req.session.billingOnly : null,
    };
    return reply.status(299).send({});
  });
  const dir = new URL("../routes/", import.meta.url);
  const files = readdirSync(dir).filter((f) => /^[a-z-]+\.ts$/.test(f));
  const register = async (target: FastifyInstance, file: string) => {
    const module = (await import(new URL(file, dir).pathname)) as Record<string, unknown>;
    for (const [name, fn] of Object.entries(module)) {
      // Each in its own scope, some add hooks of their own.
      if (/^register\w+Routes?$/.test(name)) {
        await target.register(async (scope) => {
          await (fn as (a: FastifyInstance) => Promise<void>)(scope);
        });
      }
    }
  };
  await app.register(
    async (api) => {
      for (const f of files) if (!OUTSIDE_API_PREFIX.includes(f)) await register(api, f);
      api.get("/something-new", async () => ({}));
    },
    { prefix: "/api/v1" }
  );
  for (const f of OUTSIDE_API_PREFIX) await register(app, f);
  await app.ready();
});
afterAll(() => app.close());

beforeEach(() => {
  seen = null;
  Object.assign(db, {
    status: "suspended",
    billingSuspendedAt: new Date(),
    role: "owner",
    impersonatedBy: null,
  });
});

const call = (route: Route, headers: Record<string, string> = { cookie: "lumio_session=x" }) => {
  seen = null;
  return app.inject({
    method: route.method as "GET",
    url: route.url.replace(/:[a-zA-Z]+/g, "x").replace(/\*$/, "x"),
    headers,
  });
};
const me = { method: "GET", url: "/api/v1/auth/me" };
const galleries = { method: "GET", url: "/api/v1/galleries" };

describe("owner of a studio suspended by billing", () => {
  it("covers the whole API", () => {
    expect(routes.length).toBeGreaterThan(200);
    const known = new Set(routes.map((r) => `${r.method} ${r.url}`));
    for (const r of [...BILLING_PAGE, ...NO_SESSION_NEEDED]) expect(known).toContain(r);
  });

  it("reaches the billing page with the session, and only that", async () => {
    const reached: string[] = [];
    for (const route of routes) {
      const res = await call(route);
      const name = `${route.method} ${route.url}`;
      if (seen?.billingOnly) reached.push(name);
      else if (NO_SESSION_NEEDED.includes(name) || VISITOR_ROUTE.test(route.url)) {
        expect(seen, name).toEqual({ tenantId: "", billingOnly: null });
      } else {
        expect(seen, name).toBeNull();
        expect(res.statusCode, name).toBe(403);
        if (route.method !== "HEAD") expect(res.json().error, name).toBe("billing_suspended");
      }
    }
    expect(reached.sort()).toEqual([...BILLING_PAGE].sort());
  });

  it.each([
    ["a route added later", { method: "GET", url: "/api/v1/something-new" }],
    ["another method on an allowed path", { method: "DELETE", url: "/api/v1/billing/subscription" }],
    ["an unknown path", { method: "GET", url: "/api/v1/billing/nope" }],
    ["an encoded spelling of a refused route", { method: "GET", url: "/api/v1/%67alleries" }],
    ["requesting the deletion", { method: "POST", url: "/api/v1/account/delete-request" }],
    ["ending the trial", { method: "POST", url: "/api/v1/billing/subscription/end-trial" }],
    ["the live updates", { method: "GET", url: "/ws/galleries/x" }],
  ])("refuses %s", async (_name, route) => {
    const res = await call(route);
    expect(res.statusCode).toBe(403);
    expect(seen).toBeNull();
  });

  it("gets a normal session with the next request after paying", async () => {
    expect((await call(galleries)).statusCode).toBe(403);
    Object.assign(db, { status: "active", billingSuspendedAt: null });
    await call(galleries);
    expect(seen).toEqual({ tenantId: TENANT, billingOnly: false });
  });

  it("loses the session at once when a super admin suspends by hand", async () => {
    await call(me);
    expect(seen?.billingOnly).toBe(true);
    db.billingSuspendedAt = null;
    await call(me);
    expect(seen?.billingOnly).toBeNull();
  });

  it.each([
    ["admin", () => (db.role = "admin")],
    ["member", () => (db.role = "member")],
    ["impersonated owner", () => (db.impersonatedBy = "sa1")],
    ["owner of an archived studio", () => (db.status = "archived")],
  ])("%s: no session at all", async (_name, change) => {
    change();
    await call(me);
    expect(seen).toEqual({ tenantId: "", billingOnly: null });
  });

  it("does not accept an API token", async () => {
    const headers = { authorization: "Bearer lumio_abc" };
    await call(me, headers);
    expect(seen?.billingOnly).toBeNull();
    db.status = "active";
    await call(me, headers);
    expect(seen?.billingOnly).toBe(false);
  });

  it("is no session for callers that ask on their own, such as open live connections", async () => {
    const credentials = { cookies: { lumio_session: "x" }, headers: {}, ip: "" } as Credentials;
    expect(await resolveSession(credentials)).toBeNull();
    db.status = "active";
    expect(await resolveSession(credentials)).not.toBeNull();
  });
});
