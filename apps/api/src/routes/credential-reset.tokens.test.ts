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
 *
 * Both, and a confirmed email change, also close every open mailed link of
 * the user (reset, setup, pending email change) in the same transaction.
 */

const tx = vi.hoisted(() => ({
  user: { update: vi.fn(), updateMany: vi.fn() },
  session: { deleteMany: vi.fn() },
  apiToken: { deleteMany: vi.fn() },
}));
const userFindUnique = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());
const revokeOpenTokens = vi.hoisted(() => vi.fn());
const claimSetupToken = vi.hoisted(() => vi.fn());
const lockUser = vi.hoisted(() => vi.fn());
const createSession = vi.hoisted(() => vi.fn());
const $transaction = vi.hoisted(() =>
  vi.fn(async (cb: (t: typeof tx) => unknown) => cb(tx))
);
const lookupSetupToken = vi.hoisted(() => vi.fn());
const verifyPassword = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    user: { findUnique: userFindUnique },
    $transaction,
  },
}));
vi.mock("../services/auth.js", () => ({
  createSession,
  deleteSession: vi.fn(),
  hashPassword: vi.fn().mockResolvedValue("new-hash"),
  verifyPassword,
}));
vi.mock("../services/setupToken.js", () => ({
  lookupSetupToken,
  revokeOpenTokens,
  claimSetupToken,
  lockUser,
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
  await registerAuthRoutes(app);
  await registerAccountRoutes(app);
  await app.ready();
  return app;
}

beforeEach(() => {
  for (const m of [
    tx.user.update,
    tx.user.updateMany,
    revokeOpenTokens,
    claimSetupToken,
    lockUser,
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
  claimSetupToken.mockResolvedValue(true);
  lockUser.mockResolvedValue({ status: "active", passwordHash: "old-hash" });
  tx.user.updateMany.mockResolvedValue({ count: 1 });
  $transaction.mockClear();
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

  it("closes all open mailed links in the reset transaction", async () => {
    const app = await buildApp();
    await app.inject({
      method: "POST",
      url: "/auth/reset-password",
      payload: { token: "reset-token", password: "a-new-long-password" },
    });
    expect(revokeOpenTokens).toHaveBeenCalledWith(tx, "u1");
    await app.close();
  });

  it("locks the user row before it touches any token", async () => {
    const app = await buildApp();
    await app.inject({
      method: "POST",
      url: "/auth/reset-password",
      payload: { token: "reset-token", password: "a-new-long-password" },
    });
    expect(lockUser).toHaveBeenCalledWith(tx, "u1");
    expect(lockUser.mock.invocationCallOrder[0]).toBeLessThan(
      claimSetupToken.mock.invocationCallOrder[0]
    );
    await app.close();
  });

  it("claims the link before it writes the password", async () => {
    const app = await buildApp();
    await app.inject({
      method: "POST",
      url: "/auth/reset-password",
      payload: { token: "reset-token", password: "a-new-long-password" },
    });
    expect(claimSetupToken).toHaveBeenCalledWith(tx, "rt1");
    expect(claimSetupToken.mock.invocationCallOrder[0]).toBeLessThan(
      tx.user.updateMany.mock.invocationCallOrder[0]
    );
    await app.close();
  });

  it("sets no password for a user disabled between lookup and write", async () => {
    tx.user.updateMany.mockResolvedValue({ count: 0 });
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/auth/reset-password",
      payload: { token: "reset-token", password: "a-new-long-password" },
    });
    expect(res.statusCode).toBe(404);
    expect(tx.user.updateMany).toHaveBeenCalledWith({
      where: { id: "u1", status: "active" },
      data: { passwordHash: "new-hash" },
    });
    // Rejecting the transaction is what rolls the claim back.
    await expect($transaction.mock.results[0].value).rejects.toThrow();
    expect(logEvent).not.toHaveBeenCalled();
    await app.close();
  });

  it("answers 404 and writes nothing when the link was revoked or used after the lookup", async () => {
    claimSetupToken.mockResolvedValue(false);
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/auth/reset-password",
      payload: { token: "reset-token", password: "a-new-long-password" },
    });
    expect(res.statusCode).toBe(404);
    expect(tx.user.updateMany).not.toHaveBeenCalled();
    expect(tx.session.deleteMany).not.toHaveBeenCalled();
    expect(logEvent).not.toHaveBeenCalled();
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

  it("closes all open mailed links, including a pending email change", async () => {
    const app = await buildApp({
      user: { id: "u1", tenantId: "t1", role: "owner" },
      session: { id: "sess1", tokenHash: "cookie-hash" },
      isImpersonated: false,
    });
    await app.inject({
      method: "POST",
      url: "/account/password",
      payload: { currentPassword: "old", newPassword: "a-new-long-password" },
    });
    expect(revokeOpenTokens).toHaveBeenCalledWith(tx, "u1");
    await app.close();
  });

  it("locks the user row before it closes the links", async () => {
    const app = await buildApp({
      user: { id: "u1", tenantId: "t1", role: "owner" },
      session: { id: "sess1", tokenHash: "cookie-hash" },
      isImpersonated: false,
    });
    await app.inject({
      method: "POST",
      url: "/account/password",
      payload: { currentPassword: "old", newPassword: "a-new-long-password" },
    });
    expect(lockUser).toHaveBeenCalledWith(tx, "u1");
    expect(lockUser.mock.invocationCallOrder[0]).toBeLessThan(
      revokeOpenTokens.mock.invocationCallOrder[0]
    );
    await app.close();
  });

  it("refuses when the password was changed or reset since it was verified", async () => {
    lockUser.mockResolvedValue({ status: "active", passwordHash: "reset-hash" });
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
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe("wrong_current_password");
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(revokeOpenTokens).not.toHaveBeenCalled();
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
    expect(revokeOpenTokens).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("GET /auth/confirm-email", () => {
  const user = {
    id: "u1",
    tenantId: "t1",
    email: "Old@example.com",
    status: "active",
    tenant: { name: "Studio", status: "active" },
  };
  beforeEach(() => {
    lookupSetupToken.mockResolvedValue({
      tokenId: "ec1",
      userId: "u1",
      payload: { newEmail: "new@example.com", oldEmail: "old@example.com" },
    });
    userFindUnique.mockImplementation(async ({ where }) => (where.id ? user : null));
    tx.user.updateMany.mockResolvedValue({ count: 1 });
  });

  async function confirm() {
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/auth/confirm-email?token=x" });
    await app.close();
    return res;
  }

  it("changes the address only while it is still the one at request time", async () => {
    const res = await confirm();
    expect(res.statusCode).toBe(200);
    // The condition is part of the write, not only of the check before it.
    expect(tx.user.updateMany).toHaveBeenCalledWith({
      where: { id: "u1", status: "active", email: "old@example.com" },
      data: { email: "new@example.com" },
    });
    expect(revokeOpenTokens).toHaveBeenCalledWith(tx, "u1");
  });

  it("refuses when the address changed since the request", async () => {
    tx.user.updateMany.mockResolvedValue({ count: 0 });
    const res = await confirm();
    expect(res.statusCode).toBe(404);
    expect(logEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "account.email_changed" })
    );
  });

  it("writes nothing when the link was revoked or used after the lookup", async () => {
    claimSetupToken.mockResolvedValue(false);
    const res = await confirm();
    expect(res.statusCode).toBe(404);
    expect(tx.user.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a token that does not record the old address", async () => {
    lookupSetupToken.mockResolvedValue({
      tokenId: "ec1",
      userId: "u1",
      payload: { newEmail: "new@example.com" },
    });
    const res = await confirm();
    expect(res.statusCode).toBe(404);
    expect(tx.user.updateMany).not.toHaveBeenCalled();
  });
});

describe("POST /auth/impersonate-redeem", () => {
  it("starts no session when another request redeemed the token first", async () => {
    lookupSetupToken.mockResolvedValue({
      tokenId: "im1",
      userId: "u1",
      payload: { superAdminId: "sa1" },
    });
    userFindUnique.mockResolvedValue({
      id: "u1",
      status: "active",
      tenant: { id: "t1", status: "active" },
    });
    claimSetupToken.mockResolvedValue(false);
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/auth/impersonate-redeem",
      payload: { token: "x" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_or_expired");
    expect(createSession).not.toHaveBeenCalled();
    await app.close();
  });
});
