import Fastify from "fastify";
import sensible from "@fastify/sensible";
import cookie from "@fastify/cookie";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Every route that checks a second-factor code counts attempts per account:
 * login and turning 2FA off, for studio users and super admins. The count
 * starts only after a valid password challenge (login) or session.
 */

const limit = vi.hoisted(() => ({
  reserveSecondFactorAttempt: vi.fn(),
  clearSecondFactorAttempts: vi.fn(),
}));
const totp = vi.hoisted(() => ({ verifyTotpForUser: vi.fn(), disableTotp: vi.fn() }));
const superTotp = vi.hoisted(() => ({ verifySuperTotp: vi.fn(), disableSuperTotp: vi.fn() }));
const verifyLoginChallenge = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async () => ({
        id: "u1",
        tenantId: "t1",
        status: "active",
        tenant: { status: "active" },
      })),
    },
    superAdmin: { findUnique: vi.fn(async () => ({ id: "s1" })), update: vi.fn() },
  },
}));
vi.mock("../services/second-factor-limit.js", () => limit);
vi.mock("../services/totp.js", () => totp);
vi.mock("../services/super-totp.js", () => superTotp);
vi.mock("../services/loginChallenge.js", () => ({
  verifyLoginChallenge,
  challengeMatchesPassword: () => true,
  createLoginChallenge: vi.fn(),
}));
vi.mock("../services/auth.js", () => ({
  createSession: vi.fn().mockResolvedValue({ token: "t" }),
}));
vi.mock("../services/super-auth.js", () => ({
  SUPER_ADMIN_COOKIE: "sa",
  createSuperAdminSession: vi.fn().mockResolvedValue({ token: "t" }),
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/mail.js", () => ({}));
vi.mock("../services/notifier.js", () => ({}));
vi.mock("../services/stripe-client.js", () => ({}));
vi.mock("../services/storage.js", () => ({}));
vi.mock("../services/branding.js", () => ({}));
vi.mock("../services/webauthn.js", () => ({}));

import { registerAuthRoutes } from "./auth.js";
import { registerSuperAuthRoutes } from "./super-auth.js";

async function post(url: string, payload: object) {
  const app = Fastify();
  await app.register(sensible);
  await app.register(cookie);
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireNotImpersonated", () => ({ user: { id: "u1" } }));
  app.decorateRequest("requireSuperAdmin", () => ({ admin: { id: "s1" } }));
  await registerAuthRoutes(app);
  await registerSuperAuthRoutes(app);
  const res = await app.inject({ method: "POST", url, payload });
  await app.close();
  return res;
}

const ROUTES = [
  { url: "/auth/login/totp", check: totp.verifyTotpForUser, good: true, bad: false, args: ["user-login", "u1"], uid: "u1" },
  { url: "/auth/totp/disable", check: totp.disableTotp, good: true, bad: false, args: ["user-disable", "u1"] },
  { url: "/super/auth/login/totp", check: superTotp.verifySuperTotp, good: "totp", bad: null, args: ["super-login", "s1"], uid: "s1" },
  { url: "/super/auth/totp/disable", check: superTotp.disableSuperTotp, good: true, bad: false, args: ["super-disable", "s1"] },
];

describe.each(ROUTES)("POST $url", ({ url, check, good, bad, args, uid }) => {
  const payload = { challenge: "c", token: "123456" };
  beforeEach(() => {
    vi.clearAllMocks();
    limit.reserveSecondFactorAttempt.mockResolvedValue(0);
    verifyLoginChallenge.mockReturnValue({ uid });
  });

  it("refuses without checking the code while the account has to wait", async () => {
    limit.reserveSecondFactorAttempt.mockResolvedValue(42);
    const res = await post(url, payload);
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("42");
    expect(res.json()).toMatchObject({
      error: "second_factor_throttled",
      retryAfterSeconds: 42,
    });
    expect(check).not.toHaveBeenCalled();
  });

  it("counts the attempt before the check and keeps it after a wrong code", async () => {
    check.mockResolvedValue(bad);
    const res = await post(url, payload);
    expect(res.statusCode).toBe(401);
    expect(limit.reserveSecondFactorAttempt).toHaveBeenCalledWith(...args);
    expect(limit.reserveSecondFactorAttempt.mock.invocationCallOrder[0]).toBeLessThan(
      check.mock.invocationCallOrder[0]
    );
    expect(limit.clearSecondFactorAttempts).not.toHaveBeenCalled();
  });

  it("forgets the attempts after a correct code", async () => {
    check.mockResolvedValue(good);
    const res = await post(url, payload);
    expect(res.statusCode).toBe(200);
    expect(limit.clearSecondFactorAttempts).toHaveBeenCalledWith(...args);
  });

  if (uid) {
    it("counts nothing without a valid password challenge", async () => {
      verifyLoginChallenge.mockReturnValue(null);
      const res = await post(url, payload);
      expect(res.statusCode).toBe(401);
      expect(limit.reserveSecondFactorAttempt).not.toHaveBeenCalled();
    });
  }
});
