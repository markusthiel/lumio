import Fastify from "fastify";
import sensible from "@fastify/sensible";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Bearer-token auth in the auth plugin must follow the same tenant-status
 * rule as cookie sessions (validateSession → isTenantOperational): a token
 * of a user whose tenant was suspended or archived by a super admin must not
 * authenticate. pending_deletion stays usable, like for sessions.
 */

const userFindUnique = vi.hoisted(() => vi.fn());
const validateApiToken = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    user: { findUnique: userFindUnique },
    tenant: {
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
    },
  },
}));
vi.mock("../services/apiToken.js", () => ({ validateApiToken }));
vi.mock("../services/auth.js", () => ({
  validateSession: vi.fn().mockResolvedValue(null),
}));
vi.mock("../bootstrap.js", () => ({
  getDefaultTenantId: vi.fn().mockResolvedValue(""),
}));

import authPlugin from "./auth.js";

function userRow(opts: { status?: string; tenantStatus: string }) {
  return {
    id: "u1",
    tenantId: "t1",
    role: "owner",
    status: opts.status ?? "active",
    tenant: { status: opts.tenantStatus },
  };
}

async function buildApp() {
  const app = Fastify();
  await app.register(sensible);
  await app.register(authPlugin);
  app.get("/me", async (req) => {
    const s = req.requireAuth();
    return { userId: s.user.id, tenantId: req.tenantId };
  });
  await app.ready();
  return app;
}

function callWithToken(app: Awaited<ReturnType<typeof buildApp>>) {
  return app.inject({
    url: "/me",
    headers: { authorization: "Bearer lumio_abc" },
  });
}

describe("auth plugin: Bearer token and tenant status", () => {
  beforeEach(() => {
    userFindUnique.mockReset();
    validateApiToken.mockReset().mockResolvedValue({ userId: "u1", tokenId: "tok1" });
  });

  it("authenticates a valid token of an active tenant", async () => {
    userFindUnique.mockResolvedValue(userRow({ tenantStatus: "active" }));
    const app = await buildApp();
    const res = await callWithToken(app);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ userId: "u1", tenantId: "t1" });
    await app.close();
  });

  it("keeps a pending_deletion tenant usable, like sessions do", async () => {
    userFindUnique.mockResolvedValue(userRow({ tenantStatus: "pending_deletion" }));
    const app = await buildApp();
    const res = await callWithToken(app);
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it("rejects a token of a suspended tenant with 401", async () => {
    userFindUnique.mockResolvedValue(userRow({ tenantStatus: "suspended" }));
    const app = await buildApp();
    const res = await callWithToken(app);
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("rejects a token of an archived tenant with 401", async () => {
    userFindUnique.mockResolvedValue(userRow({ tenantStatus: "archived" }));
    const app = await buildApp();
    const res = await callWithToken(app);
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("still rejects a token of an inactive user with 401", async () => {
    userFindUnique.mockResolvedValue(
      userRow({ status: "disabled", tenantStatus: "active" })
    );
    const app = await buildApp();
    const res = await callWithToken(app);
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("does not expose the tenant relation on req.session.user", async () => {
    userFindUnique.mockResolvedValue(userRow({ tenantStatus: "active" }));
    const app = Fastify();
    await app.register(sensible);
    await app.register(authPlugin);
    app.get("/raw", async (req) => ({ hasTenant: "tenant" in (req.requireAuth().user as object) }));
    await app.ready();
    const res = await app.inject({ url: "/raw", headers: { authorization: "Bearer lumio_abc" } });
    expect(res.json()).toEqual({ hasTenant: false });
    await app.close();
  });
});
