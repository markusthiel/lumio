import Fastify from "fastify";
import sensible from "@fastify/sensible";
import cookie from "@fastify/cookie";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Billing suspended the studio: its owner can sign in in every way, to choose
 * a plan. Everybody else, and everybody in a studio a super admin suspended,
 * gets the same answer as with a wrong password, so nobody can find out from
 * outside what happened to a studio.
 */

vi.hoisted(() => {
  process.env.BILLING_ENABLED = "true";
  process.env.DEPLOYMENT_MODE = "multi";
  process.env.LUMIO_DOMAIN_BASE = "lumio.example";
  process.env.PUBLIC_URL = "https://studio.lumio.example";
});

const db = vi.hoisted(() => ({
  user: {} as Record<string, unknown> & { tenant: Record<string, unknown> },
  passwordOk: true,
  tenantFindFirst: vi.fn(),
  userFindMany: vi.fn(),
}));
const createSession = vi.hoisted(() => vi.fn());
const createSetupToken = vi.hoisted(() => vi.fn());
const sendMail = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => {
  const prisma: Record<string, unknown> = {
    user: {
      findUnique: vi.fn(async () => db.user),
      findMany: db.userFindMany,
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    tenant: { findUnique: vi.fn(async () => db.user.tenant), findFirst: db.tenantFindFirst },
    session: { deleteMany: vi.fn() },
    apiToken: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    webauthnCredential: { count: vi.fn(async () => 0) },
  };
  prisma.$transaction = vi.fn(async (cb: (tx: unknown) => unknown) => cb(prisma));
  return { prisma };
});
vi.mock("../services/auth.js", () => ({
  createSession,
  hashPassword: vi.fn(async () => "new"),
  verifyPassword: vi.fn(async () => db.passwordOk),
}));
vi.mock("../services/setupToken.js", () => ({
  lookupSetupToken: vi.fn(async () => ({
    tokenId: "tok",
    userId: "u1",
    expiresAt: new Date(0),
    payload: { superAdminId: "sa1", newEmail: "n@example.com", oldEmail: "o@example.com" },
  })),
  claimSetupToken: vi.fn(async () => true),
  createSetupTokenIf: createSetupToken,
  buildResetUrl: () => "https://x/reset",
  lockUser: vi.fn(),
  revokeOpenTokens: vi.fn(),
}));
vi.mock("../services/totp.js", () => ({ verifyTotpForUser: vi.fn(async () => true) }));
vi.mock("../services/webauthn.js", () => ({
  finishAuthentication: vi.fn(async () => ({ ok: true, userId: "u1" })),
}));
vi.mock("../services/second-factor-limit.js", () => ({
  reserveSecondFactorAttempt: vi.fn(async () => 0),
  clearSecondFactorAttempts: vi.fn(),
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/mail.js", () => ({ sendMail, tmplPasswordReset: () => ({}) }));
vi.mock("../services/mail-i18n.js", () => ({ userMailLocale: async () => "en" }));
vi.mock("../services/notifier.js", () => ({ notifyTeamMemberJoined: vi.fn() }));
vi.mock("../services/stripe-client.js", () => ({}));
vi.mock("../services/branding.js", () => ({
  presignTenantAsset: vi.fn(async () => null),
  resolveTenantBranding: vi.fn(async () => null),
}));

import { createLoginChallenge } from "../services/loginChallenge.js";
import { registerAuthRoutes } from "./auth.js";

const UA = "test-agent";
const challenge = () =>
  createLoginChallenge({ userId: "u1", passwordHash: "h1", ipAddress: "127.0.0.1", userAgent: UA });

async function call(method: "GET" | "POST", url: string, payload?: object, tenantId = "t1") {
  const app = Fastify();
  await app.register(sensible);
  await app.register(cookie);
  app.decorateRequest("tenantId", tenantId);
  await registerAuthRoutes(app);
  const res = await app.inject({
    method, url, payload,
    headers: { "user-agent": UA, host: "studio-a.lumio.example" },
  });
  await app.close();
  return res;
}

const SUSPENDED = { status: "suspended", billingSuspendedAt: new Date() };
function as(role: string, tenant: object, status = "active") {
  db.user = {
    id: "u1", tenantId: "t1", email: "o@example.com", name: "O", role, status,
    passwordHash: "h1", totpEnabled: false,
    tenant: { id: "t1", name: "Studio", displayName: null, slug: "studio-a", ...tenant },
  };
}
const LOCKED_OUT: [string, () => void][] = [
  ["an admin", () => as("admin", SUSPENDED)],
  ["a member", () => as("member", SUSPENDED)],
  ["the owner of a studio suspended by hand", () => as("owner", { status: "suspended", billingSuspendedAt: null })],
  ["the owner of an archived studio", () => as("owner", { status: "archived", billingSuspendedAt: new Date() })],
];

beforeEach(() => {
  vi.clearAllMocks();
  db.passwordOk = true;
  as("owner", SUSPENDED);
  createSession.mockResolvedValue({ token: "tok", session: {}, billingOnly: true });
  createSetupToken.mockResolvedValue({ token: "tok" });
  sendMail.mockResolvedValue(true);
  db.userFindMany.mockResolvedValue([]);
  db.tenantFindFirst.mockResolvedValue(null);
});

const login = (tenantId?: string, extra = {}) =>
  call("POST", "/auth/login", { email: "o@example.com", password: "pw", ...extra }, tenantId);

describe.each([
  ["password", () => login()],
  ["TOTP", () => call("POST", "/auth/login/totp", { challenge: challenge(), token: "123456" })],
  ["passkey", () => call("POST", "/auth/webauthn/login/finish", { challenge: challenge(), challengeId: "c", response: {} })],
])("sign-in by %s", (_name, signIn) => {
  it("lets the owner in and says that it is for the billing page", async () => {
    const res = await signIn();
    expect(res.statusCode).toBe(200);
    expect(res.json().billingOnly).toBe(true);
    expect(res.headers["set-cookie"]).toContain("lumio_session=tok");
  });

  it.each(LOCKED_OUT)("refuses %s", async (_who, setUp) => {
    setUp();
    const res = await signIn();
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe("invalid_credentials");
    expect(createSession).not.toHaveBeenCalled();
  });
});

describe("password sign-in", () => {
  it("a wrong password and a locked-out user get the same answer", async () => {
    db.passwordOk = false;
    const wrong = await login();
    for (const [, setUp] of LOCKED_OUT) {
      setUp();
      db.passwordOk = true;
      expect((await login()).body).toBe(wrong.body);
    }
  });

  it("says nothing extra for an operational studio", async () => {
    as("owner", { status: "active", billingSuspendedAt: null });
    createSession.mockResolvedValue({ token: "tok", session: {}, billingOnly: false });
    expect(Object.keys((await login()).json())).toEqual(["user"]);
  });

  it("finds the studio by address on a host without a studio", async () => {
    db.userFindMany.mockImplementation(async ({ where }) => {
      expect(JSON.stringify(where)).toContain('"role":"owner"');
      return [db.user];
    });
    expect((await login("")).statusCode).toBe(200);
  });

  it("signs nobody into another studio on the host of a suspended one", async () => {
    db.tenantFindFirst.mockResolvedValue({ id: "t1" });
    db.userFindMany.mockResolvedValue([{ ...db.user, tenantId: "t2" }]);
    as("admin", SUSPENDED);
    expect((await login("")).statusCode).toBe(401);
    expect(db.userFindMany).not.toHaveBeenCalled();
    as("owner", SUSPENDED);
    expect((await login("")).statusCode).toBe(200);
  });

  it("finds the studio the owner picked", async () => {
    expect((await login("", { tenant: "studio-a" })).statusCode).toBe(200);
    as("owner", { status: "suspended", billingSuspendedAt: null });
    expect((await login("", { tenant: "studio-a" })).statusCode).toBe(401);
  });
});

describe("mailed links", () => {
  const reset = { token: "x", password: "a-long-password" };
  it("the owner can reset the password", async () => {
    expect((await call("GET", "/auth/reset-password/check?token=x")).statusCode).toBe(200);
    expect((await call("POST", "/auth/reset-password", reset)).statusCode).toBe(200);
  });

  it.each([["on the studio's host", "t1"], ["on the central host", ""]])(
    "the owner gets the reset mail %s", async (_name, tenantId) => {
      db.userFindMany.mockResolvedValue([db.user]);
      await call("POST", "/auth/forgot-password", { email: "o@example.com" }, tenantId);
      await vi.waitFor(() => expect(sendMail).toHaveBeenCalledTimes(1));
    });

  it("on the host of a suspended studio, the reset mail is only for that studio", async () => {
    db.tenantFindFirst.mockResolvedValue({ id: "t1" });
    db.userFindMany.mockResolvedValue([db.user, { ...db.user, id: "u2", tenantId: "t2" }]);
    await call("POST", "/auth/forgot-password", { email: "o@example.com" }, "");
    await vi.waitFor(() => expect(sendMail).toHaveBeenCalledTimes(1));
    expect(db.userFindMany).not.toHaveBeenCalled();
  });

  it.each(LOCKED_OUT)("%s cannot", async (_who, setUp) => {
    setUp();
    expect((await call("GET", "/auth/reset-password/check?token=x")).statusCode).toBe(409);
    expect((await call("POST", "/auth/reset-password", reset)).statusCode).toBe(409);
    await call("POST", "/auth/forgot-password", { email: "o@example.com" });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("an invited owner can accept the invitation, an invited member cannot", async () => {
    as("owner", SUSPENDED, "invited");
    expect((await call("GET", "/auth/setup-password/check?token=x")).statusCode).toBe(200);
    expect((await call("POST", "/auth/setup-password", reset)).statusCode).toBe(200);
    as("member", SUSPENDED, "invited");
    expect((await call("GET", "/auth/setup-password/check?token=x")).statusCode).toBe(409);
    expect((await call("POST", "/auth/setup-password", reset)).statusCode).toBe(409);
  });

  it("no address change and no impersonation while suspended", async () => {
    expect((await call("GET", "/auth/confirm-email?token=x")).statusCode).toBe(409);
    expect((await call("POST", "/auth/impersonate-redeem", { token: "x" })).statusCode).toBe(400);
    expect(createSession).not.toHaveBeenCalled();
  });
});

describe("GET /auth/tenant-context", () => {
  it("shows the login form on the studio's own host, without its status", async () => {
    db.tenantFindFirst.mockImplementation(async ({ where }) => {
      expect(where).toMatchObject({ id: "t1", status: "suspended", billingSuspendedAt: { not: null } });
      return { id: "t1" };
    });
    const { tenant } = (await call("GET", "/auth/tenant-context", undefined, "")).json();
    expect(tenant).toMatchObject({ slug: "studio-a", status: "active" });
  });

  it("stays empty for a studio suspended by hand", async () => {
    const res = await call("GET", "/auth/tenant-context", undefined, "");
    expect(res.json()).toEqual({ tenant: null, branding: null, login: null });
  });
});
