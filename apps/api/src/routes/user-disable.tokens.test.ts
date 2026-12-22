import Fastify from "fastify";
import sensible from "@fastify/sensible";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Disabling a user must cut off every credential of that user: sessions,
 * API tokens and open mailed links (setup, reset, email change). A token is inert while the user is disabled, but it would work
 * again as soon as the user is re-enabled, although all sessions are gone.
 *
 *  - PATCH /team/:userId (owner/admin in the studio)
 *  - PATCH /super/users/:userId (super admin)
 *
 * Both delete sessions and API tokens in the same transaction as the status
 * change and audit the token revocation like the password flows do.
 * Removing a user (DELETE /team/:userId) needs nothing extra: sessions and
 * API tokens are deleted by the foreign-key cascade.
 */

const tx = vi.hoisted(() => ({
  $queryRaw: vi.fn(), // the tenant lock, see lib/last-owner.ts
  user: { findFirst: vi.fn(), findUnique: vi.fn(), count: vi.fn(), update: vi.fn() },
  session: { deleteMany: vi.fn() },
  apiToken: { deleteMany: vi.fn() },
  passwordResetToken: { updateMany: vi.fn() },
  $queryRaw: vi.fn(),
}));
const userFindFirst = vi.hoisted(() => vi.fn());
const userFindUnique = vi.hoisted(() => vi.fn());
const userUpdateOutsideTx = vi.hoisted(() => vi.fn());
const sessionDeleteOutsideTx = vi.hoisted(() => vi.fn());
const tokenDeleteOutsideTx = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    user: {
      findFirst: userFindFirst,
      findUnique: userFindUnique,
      update: userUpdateOutsideTx,
    },
    session: { deleteMany: sessionDeleteOutsideTx },
    apiToken: { deleteMany: tokenDeleteOutsideTx },
    $transaction: vi.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
  },
}));
vi.mock("../services/audit.js", () => ({ logEvent }));

import { registerTeamRoutes } from "./team.js";
import { registerSuperTenantRoutes } from "./super-tenants.js";

const ACTOR = "00000000-0000-0000-0000-00000000000a";
const TARGET = "00000000-0000-0000-0000-00000000000b";

const TARGET_ROW = {
  id: TARGET,
  tenantId: "t1",
  email: "member@example.com",
  name: "Member",
  role: "member",
  status: "active",
};

async function buildApp() {
  const app = Fastify();
  await app.register(sensible);
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return {
      user: { id: ACTOR, tenantId: "t1", role: "owner" },
      session: { id: "s1", tokenHash: "h1" },
      isImpersonated: false,
    };
  });
  app.decorateRequest("requireNotImpersonated", function () {});
  app.decorateRequest("requireSuperAdmin", function () {
    return { admin: { id: "sa1" } };
  });
  await registerTeamRoutes(app);
  await registerSuperTenantRoutes(app);
  await app.ready();
  return app;
}

const ROUTES = [
  { name: "PATCH /team/:userId", url: `/team/${TARGET}`, actorType: "user", actorId: ACTOR },
  {
    name: "PATCH /super/users/:userId",
    url: `/super/users/${TARGET}`,
    actorType: "super_admin",
    actorId: "sa1",
  },
] as const;

describe.each(ROUTES)("$name", (route) => {
  beforeEach(() => {
    vi.clearAllMocks();
    userFindFirst.mockResolvedValue(TARGET_ROW);
    userFindUnique.mockResolvedValue(TARGET_ROW);
    tx.user.findFirst.mockResolvedValue(TARGET_ROW);
    tx.user.findUnique.mockResolvedValue(TARGET_ROW);
    tx.user.count.mockResolvedValue(1);
    tx.user.update.mockImplementation(async ({ data }) => ({ ...TARGET_ROW, ...data }));
    userUpdateOutsideTx.mockImplementation(async ({ data }) => ({ ...TARGET_ROW, ...data }));
    tx.session.deleteMany.mockResolvedValue({ count: 1 });
    tx.apiToken.deleteMany.mockResolvedValue({ count: 2 });
    tx.$queryRaw.mockResolvedValue([{ status: "active" }]);
    logEvent.mockResolvedValue(undefined);
  });

  async function patch(payload: Record<string, unknown>) {
    const app = await buildApp();
    const res = await app.inject({ method: "PATCH", url: route.url, payload });
    await app.close();
    return res;
  }

  it("deletes sessions and API tokens in the transaction of the status change", async () => {
    const res = await patch({ status: "disabled" });
    expect(res.statusCode).toBe(200);
    expect(tx.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "disabled" }) })
    );
    expect(tx.session.deleteMany).toHaveBeenCalledWith({ where: { userId: TARGET } });
    expect(tx.apiToken.deleteMany).toHaveBeenCalledWith({ where: { userId: TARGET } });
    // nothing of it outside the transaction
    expect(userUpdateOutsideTx).not.toHaveBeenCalled();
    expect(sessionDeleteOutsideTx).not.toHaveBeenCalled();
    expect(tokenDeleteOutsideTx).not.toHaveBeenCalled();
  });

  it("closes the open mailed links in the same transaction", async () => {
    await patch({ status: "disabled" });
    expect(tx.passwordResetToken.updateMany).toHaveBeenCalledWith({
      where: { userId: TARGET, usedAt: null },
      data: { usedAt: expect.any(Date) },
    });
  });

  it("locks the user row before it closes the links", async () => {
    await patch({ status: "disabled" });
    expect(tx.$queryRaw).toHaveBeenCalled();
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.passwordResetToken.updateMany.mock.invocationCallOrder[0]
    );
  });

  it("audits the revoked tokens", async () => {
    await patch({ status: "disabled" });
    expect(logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "t1",
        actorType: route.actorType,
        actorId: route.actorId,
        action: "auth.token.revoke_all",
        targetType: "user",
        targetId: TARGET,
        payload: { reason: "user_disabled", count: 2 },
      })
    );
  });

  it("writes no token audit entry when the user had no tokens", async () => {
    tx.apiToken.deleteMany.mockResolvedValue({ count: 0 });
    await patch({ status: "disabled" });
    expect(tx.apiToken.deleteMany).toHaveBeenCalled();
    expect(
      logEvent.mock.calls.some((c) => c[0].action === "auth.token.revoke_all")
    ).toBe(false);
  });

  it("keeps sessions and tokens when the user is enabled", async () => {
    const res = await patch({ status: "active" });
    expect(res.statusCode).toBe(200);
    expect(tx.session.deleteMany).not.toHaveBeenCalled();
    expect(tx.passwordResetToken.updateMany).not.toHaveBeenCalled();
    expect(tx.apiToken.deleteMany).not.toHaveBeenCalled();
    expect(sessionDeleteOutsideTx).not.toHaveBeenCalled();
    expect(tokenDeleteOutsideTx).not.toHaveBeenCalled();
  });

  it("keeps sessions and tokens on a rename", async () => {
    const res = await patch({ name: "New Name" });
    expect(res.statusCode).toBe(200);
    expect(tx.apiToken.deleteMany).not.toHaveBeenCalled();
    expect(tokenDeleteOutsideTx).not.toHaveBeenCalled();
  });
});
