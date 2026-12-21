import Fastify from "fastify";
import sensible from "@fastify/sensible";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Resetting or changing the password must also cut off API tokens, the same
 * way it cuts off sessions. Otherwise someone who minted a token with a
 * stolen session keeps access after the owner reset the password.
 *
 *  - POST /auth/reset-password ("I lost control of my account"): all
 *    sessions and all API tokens of the user go, in the same transaction.
 *  - POST /account/password (voluntary change while logged in): all OTHER
 *    sessions go, so all API tokens go too, except the token the request is
 *    authenticated with (it is the "current session" in that case).
 */

const tx = vi.hoisted(() => ({
  user: { update: vi.fn() },
  passwordResetToken: { update: vi.fn() },
  session: { deleteMany: vi.fn() },
  apiToken: { deleteMany: vi.fn() },
}));
const userFindUnique = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());
const lookupSetupToken = vi.hoisted(() => vi.fn());
const verifyPassword = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    user: { findUnique: userFindUnique },
    $transaction: vi.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
  },
}));
vi.mock("../services/auth.js", () => ({
  createSession: vi.fn(),
  deleteSession: vi.fn(),
  hashPassword: vi.fn().mockResolvedValue("new-hash"),
  verifyPassword,
}));
vi.mock("../services/setupToken.js", () => ({
  lookupSetupToken,
  consumeSetupToken: vi.fn(),
  createSetupToken: vi.fn(),
  buildResetUrl: vi.fn(),
  buildEmailChangeUrl: vi.fn(),
}));
vi.mock("../services/audit.js", () => ({ logEvent }));
vi.mock("../services/mail.js", () => ({}));
vi.mock("../services/notifier.js", () => ({}));
vi.mock("../services/stripe-client.js", () => ({}));
vi.mock("../services/storage.js", () => ({}));
vi.mock("../services/branding.js", () => ({}));
vi.mock("../services/webauthn.js", () => ({}));
vi.mock("../services/totp.js", () => ({}));
vi.mock("../services/tenant-deletion.js", () => ({}));

import { registerAuthRoutes } from "./auth.js";
import { registerAccountRoutes } from "./account.js";

type Session = {
  user: { id: string; tenantId: string; role: string };
  session: { id: string; tokenHash: string };
  isImpersonated: boolean;
};

async function buildApp(session: Session | null = null) {
  const app = Fastify();
  await app.register(sensible);
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("session", null);
  app.decorateRequest("requireAuth", function () {
    if (!session) throw app.httpErrors.unauthorized();
    return session;
  });
  app.decorateRequest("requireNotImpersonated", function () {
    if (!session) throw app.httpErrors.unauthorized();
    return session;
  });
  await registerAuthRoutes(app);
  await registerAccountRoutes(app);
  await app.ready();
  return app;
}

beforeEach(() => {
  for (const m of [
    tx.user.update,
    tx.passwordResetToken.update,
    tx.session.deleteMany,
    tx.apiToken.deleteMany,
    userFindUnique,
    logEvent,
    lookupSetupToken,
    verifyPassword,
  ]) {
    m.mockReset();
  }
  tx.session.deleteMany.mockResolvedValue({ count: 1 });
  tx.apiToken.deleteMany.mockResolvedValue({ count: 2 });
  logEvent.mockResolvedValue(undefined);
});

describe("POST /auth/reset-password", () => {
  beforeEach(() => {
    lookupSetupToken.mockResolvedValue({ tokenId: "rt1", userId: "u1" });
    userFindUnique.mockResolvedValue({
      id: "u1",
      tenantId: "t1",
      status: "active",
      tenant: { status: "active" },
    });
  });

  it("deletes all API tokens of the user in the reset transaction", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/auth/reset-password",
      payload: { token: "reset-token", password: "a-new-long-password" },
    });
    expect(res.statusCode).toBe(200);
    expect(tx.session.deleteMany).toHaveBeenCalledWith({ where: { userId: "u1" } });
    expect(tx.apiToken.deleteMany).toHaveBeenCalledWith({ where: { userId: "u1" } });
    await app.close();
  });

  it("writes an audit entry for the revoked tokens", async () => {
    const app = await buildApp();
    await app.inject({
      method: "POST",
      url: "/auth/reset-password",
      payload: { token: "reset-token", password: "a-new-long-password" },
    });
    expect(logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "t1",
        actorType: "user",
        actorId: "u1",
        action: "auth.token.revoke_all",
        targetType: "user",
        targetId: "u1",
        payload: { reason: "password_reset", count: 2 },
      })
    );
    await app.close();
  });

  it("writes no token audit entry when the user had no tokens", async () => {
    tx.apiToken.deleteMany.mockResolvedValue({ count: 0 });
    const app = await buildApp();
    await app.inject({
      method: "POST",
      url: "/auth/reset-password",
      payload: { token: "reset-token", password: "a-new-long-password" },
    });
    expect(logEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "auth.token.revoke_all" })
    );
    await app.close();
  });
});

describe("POST /account/password", () => {
  beforeEach(() => {
    userFindUnique.mockResolvedValue({ id: "u1", passwordHash: "old-hash" });
    verifyPassword.mockResolvedValue(true);
  });

  it("deletes the user's API tokens along with the other sessions (cookie session)", async () => {
    const app = await buildApp({
      user: { id: "u1", tenantId: "t1", role: "owner" },
      session: { id: "sess1", tokenHash: "cookie-hash" },
      isImpersonated: false,
    });
    const res = await app.inject({
      method: "POST",
      url: "/account/password",
      payload: { currentPassword: "old", newPassword: "a-new-long-password" },
    });
    expect(res.statusCode).toBe(200);
    expect(tx.session.deleteMany).toHaveBeenCalledWith({
      where: { userId: "u1", tokenHash: { not: "cookie-hash" } },
    });
    expect(tx.apiToken.deleteMany).toHaveBeenCalledWith({
      where: { userId: "u1", id: { not: "sess1" } },
    });
    expect(logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "auth.token.revoke_all",
        actorId: "u1",
        targetId: "u1",
        payload: { reason: "password_change", count: 2 },
      })
    );
    await app.close();
  });

  it("keeps the API token the change was made with, like the current session", async () => {
    // Bearer requests carry a pseudo session whose id is the token id.
    const app = await buildApp({
      user: { id: "u1", tenantId: "t1", role: "owner" },
      session: { id: "tok-current", tokenHash: "" },
      isImpersonated: false,
    });
    await app.inject({
      method: "POST",
      url: "/account/password",
      payload: { currentPassword: "old", newPassword: "a-new-long-password" },
    });
    expect(tx.apiToken.deleteMany).toHaveBeenCalledWith({
      where: { userId: "u1", id: { not: "tok-current" } },
    });
    await app.close();
  });

  it("revokes nothing when the current password is wrong", async () => {
    verifyPassword.mockResolvedValue(false);
    const app = await buildApp({
      user: { id: "u1", tenantId: "t1", role: "owner" },
      session: { id: "sess1", tokenHash: "cookie-hash" },
      isImpersonated: false,
    });
    const res = await app.inject({
      method: "POST",
      url: "/account/password",
      payload: { currentPassword: "nope", newPassword: "a-new-long-password" },
    });
    expect(res.statusCode).toBe(401);
    expect(tx.apiToken.deleteMany).not.toHaveBeenCalled();
    await app.close();
  });
});
