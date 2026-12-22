import Fastify from "fastify";
import sensible from "@fastify/sensible";
import cookie from "@fastify/cookie";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * While a super admin impersonates a user, nothing may be created that
 * outlives the one-hour support session: API tokens, passkeys, TOTP and
 * backup codes, team invites, role or status changes. All of these answer
 * 403 { error: "impersonation_not_allowed" } through one shared guard
 * (req.requireNotImpersonated()) and touch nothing. Ordinary support actions
 * keep working.
 *
 * The real auth plugin runs here; only the session lookup is stubbed.
 */

const session = vi.hoisted(() => ({
  current: null as null | {
    user: Record<string, unknown>;
    session: Record<string, unknown>;
    isImpersonated: boolean;
  },
}));
const prisma = vi.hoisted(() => ({
  user: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
    count: vi.fn(),
    findMany: vi.fn(),
  },
  tenant: { findUnique: vi.fn(), findFirst: vi.fn() },
  session: { deleteMany: vi.fn() },
  apiToken: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
  // Role and status changes run in a transaction that locks the tenant row;
  // the mock hands itself in as tx.
  $queryRaw: vi.fn(),
  $transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb(prisma)),
}));
const createApiToken = vi.hoisted(() => vi.fn());
const totp = vi.hoisted(() => ({
  setupTotp: vi.fn(),
  activateTotp: vi.fn(),
  disableTotp: vi.fn(),
  verifyTotpForUser: vi.fn(),
  backupCodeCount: vi.fn(),
}));
const webauthn = vi.hoisted(() => ({
  startRegistration: vi.fn(),
  finishRegistration: vi.fn(),
  startAuthentication: vi.fn(),
  finishAuthentication: vi.fn(),
  listCredentials: vi.fn(),
  deleteCredential: vi.fn(),
}));
const createSetupToken = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({ prisma }));
vi.mock("../services/auth.js", () => ({
  validateSession: vi.fn(async () => session.current),
  createSession: vi.fn(),
  deleteSession: vi.fn(),
  hashPassword: vi.fn().mockResolvedValue("hash"),
  verifyPassword: vi.fn().mockResolvedValue(true),
}));
vi.mock("../bootstrap.js", () => ({
  getDefaultTenantId: vi.fn().mockResolvedValue(""),
}));
vi.mock("../services/apiToken.js", () => ({
  validateApiToken: vi.fn().mockResolvedValue(null),
  createApiToken,
  listApiTokens: vi.fn().mockResolvedValue([]),
  revokeApiToken: vi.fn().mockResolvedValue(true),
}));
vi.mock("../services/totp.js", () => totp);
vi.mock("../services/webauthn.js", () => webauthn);
vi.mock("../services/setupToken.js", () => ({
  createSetupToken,
  buildSetupUrl: vi.fn().mockReturnValue("https://x/setup"),
  lookupSetupToken: vi.fn(),
  claimSetupToken: vi.fn(),
  buildResetUrl: vi.fn(),
}));
vi.mock("../services/outbound-mail-gate.js", () => ({
  canSendExternalMail: vi.fn().mockResolvedValue(true),
  CHECKOUT_REQUIRED_ERROR: { error: "checkout_required" },
}));
vi.mock("../services/audit.js", () => ({ logEvent }));
vi.mock("../services/mail.js", () => ({
  sendMail: vi.fn(),
  tmplOwnerSetup: vi.fn().mockReturnValue({}),
}));
vi.mock("../services/mail-i18n.js", () => ({
  userMailLocale: vi.fn().mockResolvedValue("en"),
  normalizeLocale: vi.fn(),
}));
vi.mock("../services/notifier.js", () => ({}));
vi.mock("../services/stripe-client.js", () => ({}));
vi.mock("../services/storage.js", () => ({}));
vi.mock("../services/branding.js", () => ({}));

import authPlugin from "../plugins/auth.js";
import { registerAuthRoutes } from "./auth.js";
import { registerTeamRoutes } from "./team.js";
import { registerTokenRoutes } from "./tokens.js";

function sessionFor(isImpersonated: boolean) {
  return {
    user: { id: "u1", tenantId: "t1", role: "owner", name: "Owner", email: "o@x.de" },
    session: { id: "s1", tokenHash: "h" },
    isImpersonated,
  };
}

async function buildApp() {
  const app = Fastify();
  // Every request carries a session cookie; validateSession decides.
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
  await registerAuthRoutes(app);
  await registerTeamRoutes(app);
  await registerTokenRoutes(app);
  await app.ready();
  return app;
}

const guarded: Array<{ name: string; method: "POST" | "PATCH" | "DELETE"; url: string; payload?: object; untouched: () => unknown[] }> = [
  { name: "create API token", method: "POST", url: "/auth/tokens", payload: { name: "LR" }, untouched: () => [createApiToken] },
  { name: "TOTP setup", method: "POST", url: "/auth/totp/setup", untouched: () => [totp.setupTotp] },
  { name: "TOTP activate (backup codes)", method: "POST", url: "/auth/totp/activate", payload: { token: "123456" }, untouched: () => [totp.activateTotp] },
  { name: "TOTP disable", method: "POST", url: "/auth/totp/disable", payload: { token: "123456" }, untouched: () => [totp.disableTotp] },
  { name: "passkey register start", method: "POST", url: "/auth/webauthn/register/start", untouched: () => [webauthn.startRegistration] },
  { name: "passkey register finish", method: "POST", url: "/auth/webauthn/register/finish", payload: { response: {}, label: "Key" }, untouched: () => [webauthn.finishRegistration] },
  { name: "passkey delete", method: "DELETE", url: "/auth/webauthn/c1", payload: { currentPassword: "pw" }, untouched: () => [webauthn.deleteCredential] },
  { name: "team invite", method: "POST", url: "/team", payload: { email: "new@x.de", name: "New", role: "owner" }, untouched: () => [prisma.user.create, createSetupToken] },
  { name: "team resend invite", method: "POST", url: "/team/u2/resend", untouched: () => [createSetupToken] },
  { name: "team role change", method: "PATCH", url: "/team/u2", payload: { role: "owner" }, untouched: () => [prisma.user.update] },
  { name: "team status change", method: "PATCH", url: "/team/u2", payload: { status: "active" }, untouched: () => [prisma.user.update] },
];

describe("impersonation guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.user.findFirst.mockResolvedValue({
      id: "u2",
      tenantId: "t1",
      role: "member",
      status: "invited",
      name: "Member",
      email: "m@x.de",
    });
    prisma.user.update.mockImplementation(async ({ data }: { data: object }) => ({
      id: "u2",
      email: "m@x.de",
      name: "Member",
      role: "member",
      status: "invited",
      ...data,
    }));
    prisma.tenant.findUnique.mockResolvedValue({ id: "t1", name: "Studio", status: "active" });
    // Looked up by address: nobody has it yet. By id: the user itself.
    prisma.user.findUnique.mockImplementation(async ({ where }) =>
      where.id ? { id: where.id, passwordHash: "hash" } : null
    );
    prisma.user.create.mockResolvedValue({ id: "u3", email: "new@x.de", name: "New", role: "owner", status: "invited" });
    createSetupToken.mockResolvedValue({ token: "setup" });
    createApiToken.mockResolvedValue({ plaintext: "lumio_x", record: { id: "tok", name: "LR", createdAt: new Date(0) } });
    totp.setupTotp.mockResolvedValue({ qrDataUrl: "q", otpauthUri: "o" });
    totp.activateTotp.mockResolvedValue({ backupCodes: ["a"] });
    totp.disableTotp.mockResolvedValue(true);
    webauthn.startRegistration.mockResolvedValue({});
    webauthn.finishRegistration.mockResolvedValue({ ok: true, credentialId: "c1" });
    webauthn.deleteCredential.mockResolvedValue(true);
    webauthn.listCredentials.mockResolvedValue([]);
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
      expect(res.statusCode).not.toBe(403);
      expect(res.statusCode).toBeLessThan(400);
      await app.close();
    });
  }

  it("still answers 401 without a session", async () => {
    session.current = null;
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/auth/totp/setup" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  describe("support actions stay available while impersonating", () => {
    beforeEach(() => {
      session.current = sessionFor(true);
    });

    it("renames a team member", async () => {
      const app = await buildApp();
      const res = await app.inject({ method: "PATCH", url: "/team/u2", payload: { name: "Renamed" } });
      expect(res.statusCode).toBe(200);
      expect(prisma.user.update).toHaveBeenCalled();
      await app.close();
    });

    it("lists passkeys and API tokens", async () => {
      const app = await buildApp();
      expect((await app.inject({ method: "GET", url: "/auth/webauthn" })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/auth/tokens" })).statusCode).toBe(200);
      await app.close();
    });

    it("revokes an API token (removes access, grants none)", async () => {
      const app = await buildApp();
      const res = await app.inject({ method: "DELETE", url: "/auth/tokens/tok" });
      expect(res.statusCode).toBe(200);
      await app.close();
    });
  });
});
