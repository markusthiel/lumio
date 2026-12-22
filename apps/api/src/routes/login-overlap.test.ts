import Fastify from "fastify";
import sensible from "@fastify/sensible";
import cookie from "@fastify/cookie";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Every route that logs a user in checks the account first and creates the
 * session later. createSession() refuses if the account changed in between;
 * then the route must answer like a failed login and set no cookie.
 */

const USER = vi.hoisted(() => ({
  id: "u1",
  tenantId: "t1",
  email: "a@example.com",
  name: "A",
  role: "member",
  status: "active",
  passwordHash: "h1",
  totpEnabled: false,
  tenant: { id: "t1", name: "Studio", displayName: null, slug: "studio", status: "active" },
}));
const createSession = vi.hoisted(() => vi.fn());
const createApiToken = vi.hoisted(() => vi.fn());
const verifyTotpForUser = vi.hoisted(() => vi.fn());
const reserveSecondFactorAttempt = vi.hoisted(() => vi.fn());
const finishAuthentication = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => {
  const prisma: Record<string, unknown> = {
    user: {
      findUnique: vi.fn(async () => USER),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    webauthnCredential: { count: vi.fn(async () => 0) },
  };
  prisma.$transaction = vi.fn(async (cb: (tx: unknown) => unknown) => cb(prisma));
  return { prisma };
});
vi.mock("../services/auth.js", () => ({
  createSession,
  hashPassword: vi.fn().mockResolvedValue("new-hash"),
  verifyPassword: vi.fn().mockResolvedValue(true),
}));
vi.mock("../services/apiToken.js", () => ({ createApiToken }));
vi.mock("../services/setupToken.js", () => ({
  lookupSetupToken: vi.fn(async () => ({
    tokenId: "tok",
    userId: "u1",
    payload: { superAdminId: "sa1" },
  })),
  claimSetupToken: vi.fn().mockResolvedValue(true),
  lockUser: vi.fn(),
  revokeOpenTokens: vi.fn(),
}));
vi.mock("../services/totp.js", () => ({ verifyTotpForUser }));
vi.mock("../services/webauthn.js", () => ({
  finishAuthentication,
}));
vi.mock("../services/second-factor-limit.js", () => ({
  reserveSecondFactorAttempt,
  clearSecondFactorAttempts: vi.fn(),
}));
vi.mock("../services/audit.js", () => ({ logEvent }));
vi.mock("../services/mail.js", () => ({}));
vi.mock("../services/notifier.js", () => ({ notifyTeamMemberJoined: vi.fn() }));
vi.mock("../services/stripe-client.js", () => ({}));
vi.mock("../services/storage.js", () => ({}));
vi.mock("../services/branding.js", () => ({}));

import { createLoginChallenge } from "../services/loginChallenge.js";
import { registerAuthRoutes } from "./auth.js";
import { registerTokenRoutes } from "./tokens.js";

const UA = "test-agent";
/** A challenge as /auth/login issues it after checking `passwordHash`. */
const challenge = (passwordHash = "h1") =>
  createLoginChallenge({ userId: "u1", passwordHash, ipAddress: "127.0.0.1", userAgent: UA });

async function post(url: string, payload: object) {
  const app = Fastify();
  await app.register(sensible);
  await app.register(cookie);
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireNotImpersonated", () => ({ user: USER, session: { id: "s1" } }));
  await registerAuthRoutes(app);
  await registerTokenRoutes(app);
  const res = await app.inject({ method: "POST", url, payload, headers: { "user-agent": UA } });
  await app.close();
  return res;
}

const ROUTES = [
  {
    url: "/auth/login",
    body: () => ({ email: USER.email, password: "pw" }),
    hash: "h1",
    refused: 401,
  },
  {
    url: "/auth/login/totp",
    body: () => ({ challenge: challenge(), token: "123456" }),
    hash: "h1",
    refused: 401,
  },
  {
    url: "/auth/webauthn/login/finish",
    body: () => ({ challenge: challenge(), challengeId: "c", response: {} }),
    hash: "h1",
    refused: 401,
  },
  {
    url: "/auth/setup-password",
    body: () => ({ token: "x", password: "a-new-long-password" }),
    hash: "new-hash",
    status: "invited",
    refused: 401,
  },
  { url: "/auth/impersonate-redeem", body: () => ({ token: "x" }), hash: undefined, refused: 400 },
];

beforeEach(() => {
  vi.clearAllMocks();
  USER.status = "active";
  createSession.mockResolvedValue({ token: "sess" });
  verifyTotpForUser.mockResolvedValue(true);
  finishAuthentication.mockResolvedValue({ ok: true, userId: "u1" });
  reserveSecondFactorAttempt.mockResolvedValue(0);
});

describe.each(ROUTES)("POST $url", ({ url, body, hash, status, refused }) => {
  beforeEach(() => {
    USER.status = status ?? "active";
  });

  it("ties the session to what was checked", async () => {
    const res = await post(url, body());
    expect(res.statusCode).toBe(200);
    expect(res.headers["set-cookie"]).toBeDefined();
    expect(createSession.mock.calls[0][0].passwordHash).toBe(hash);
  });

  it("does not log in when the account changed meanwhile", async () => {
    createSession.mockResolvedValue(null);
    const res = await post(url, body());
    expect(res.statusCode).toBe(refused);
    expect(res.headers["set-cookie"]).toBeUndefined();
    const actions = logEvent.mock.calls.map((c) => c[0].action);
    expect(actions.filter((a) => /login(\.totp)?$|redeemed$/.test(a))).toEqual([]);
  });
});

describe("POST /auth/login/totp with a challenge for an earlier password", () => {
  it("is refused before the code is checked or counted", async () => {
    const res = await post("/auth/login/totp", { challenge: challenge("old"), token: "123456" });
    expect(res.statusCode).toBe(401);
    expect(reserveSecondFactorAttempt).not.toHaveBeenCalled();
    expect(verifyTotpForUser).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
  });
});

describe("POST /auth/webauthn/login/finish with a challenge for an earlier password", () => {
  it("is refused before the passkey is checked", async () => {
    const res = await post("/auth/webauthn/login/finish", {
      challenge: challenge("old"),
      challengeId: "c",
      response: {},
    });
    expect(res.statusCode).toBe(401);
    expect(finishAuthentication).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
  });
});

describe("POST /auth/tokens", () => {
  it("answers 401 when the session was ended meanwhile", async () => {
    createApiToken.mockResolvedValue(null);
    const res = await post("/auth/tokens", { name: "LR" });
    expect(createApiToken.mock.calls[0][0]).toMatchObject({ userId: "u1", sessionId: "s1" });
    expect(res.statusCode).toBe(401);
    expect(logEvent).not.toHaveBeenCalled();
  });
});
