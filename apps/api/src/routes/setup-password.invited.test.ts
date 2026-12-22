import Fastify from "fastify";
import sensible from "@fastify/sensible";
import cookie from "@fastify/cookie";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A setup link activates an account and logs in. It is meant for invited
 * users only: someone who was disabled before accepting the invitation must
 * not be able to activate the account with the link they still have.
 */

const tx = vi.hoisted(() => ({ user: { updateMany: vi.fn(), update: vi.fn() },
}));
const userFindUnique = vi.hoisted(() => vi.fn());
const createSession = vi.hoisted(() => vi.fn());
const claimSetupToken = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    user: { findUnique: userFindUnique },
    $transaction: vi.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
  },
}));
vi.mock("../services/auth.js", () => ({
  createSession,
  deleteSession: vi.fn(),
  hashPassword: vi.fn().mockResolvedValue("new-hash"),
  verifyPassword: vi.fn(),
}));
vi.mock("../services/setupToken.js", () => ({
  lookupSetupToken: vi.fn(async () => ({
    tokenId: "st1",
    userId: "u1",
    expiresAt: new Date(Date.now() + 1000),
    payload: null,
  })),

  claimSetupToken,
  lockUser: vi.fn(),
  revokeOpenTokens: vi.fn(),
  createSetupToken: vi.fn(),
  buildResetUrl: vi.fn(),
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/mail.js", () => ({}));
vi.mock("../services/notifier.js", () => ({ notifyTeamMemberJoined: vi.fn() }));
vi.mock("../services/stripe-client.js", () => ({}));
vi.mock("../services/storage.js", () => ({}));
vi.mock("../services/branding.js", () => ({}));
vi.mock("../services/webauthn.js", () => ({}));
vi.mock("../services/totp.js", () => ({}));

import { registerAuthRoutes } from "./auth.js";

const userWith = (status: string) => ({
  id: "u1",
  tenantId: "t1",
  email: "a@example.com",
  name: "A",
  role: "member",
  status,
  tenant: { name: "Studio", displayName: null, status: "active" },
});

async function call(method: "GET" | "POST") {
  const app = Fastify();
  await app.register(sensible);
  await app.register(cookie);
  app.decorateRequest("tenantId", "t1");
  await registerAuthRoutes(app);
  const res =
    method === "GET"
      ? await app.inject({ method, url: "/auth/setup-password/check?token=x" })
      : await app.inject({
          method,
          url: "/auth/setup-password",
          payload: { token: "x", password: "a-new-long-password" },
        });
  await app.close();
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  claimSetupToken.mockResolvedValue(true);

  createSession.mockResolvedValue({ token: "s" });
  tx.user.updateMany.mockResolvedValue({ count: 1 });
});

describe.each(["disabled", "active"])("setup link of a user who is %s", (status) => {
  beforeEach(() => userFindUnique.mockResolvedValue(userWith(status)));

  it("is reported as invalid by the check route", async () => {
    const res = await call("GET");
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "invalid_or_expired" });
  });

  it("neither sets a password nor logs in", async () => {
    const res = await call("POST");
    expect(res.statusCode).toBe(404);
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.user.updateMany).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
  });
});

describe("setup link of an invited user", () => {
  beforeEach(() => userFindUnique.mockResolvedValue(userWith("invited")));

  it("passes the check route", async () => {
    expect((await call("GET")).statusCode).toBe(200);
  });

  it("activates the account, with the status as a condition of the write", async () => {
    const res = await call("POST");
    expect(res.statusCode).toBe(200);
    expect(tx.user.updateMany).toHaveBeenCalledWith({
      where: { id: "u1", status: "invited" },
      data: { passwordHash: "new-hash", status: "active" },
    });
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it("does not log in when the user was disabled in the meantime", async () => {
    tx.user.updateMany.mockResolvedValue({ count: 0 });
    const res = await call("POST");
    expect(res.statusCode).toBe(404);
    expect(createSession).not.toHaveBeenCalled();
  });

  it("writes nothing when the link was revoked or used after the lookup", async () => {
    claimSetupToken.mockResolvedValue(false);
    const res = await call("POST");
    expect(res.statusCode).toBe(404);
    expect(tx.user.updateMany).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
  });
});
