import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /auth/checkout-login — the auto-login on /welcome after the public
 * signup checkout.
 *
 * A Checkout Session id is not a credential: it is in the success_url query
 * string, and POST /billing/subscription hands one to every logged-in team
 * member. The route may therefore only log in for a completed signup
 * checkout, shortly after it was created, once, and never past a second
 * factor.
 */

const retrieve = vi.hoisted(() => vi.fn());
const tenantFindUnique = vi.hoisted(() => vi.fn());
const userFindUnique = vi.hoisted(() => vi.fn());
const passkeyCount = vi.hoisted(() => vi.fn());
const tokenCreate = vi.hoisted(() => vi.fn());
const createSession = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());

vi.mock("../config.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../config.js")>();
  return { ...orig, config: { ...orig.config, BILLING_ENABLED: true } };
});

vi.mock("../db.js", () => ({
  prisma: {
    tenant: { findUnique: tenantFindUnique },
    user: { findUnique: userFindUnique },
    webauthnCredential: { count: passkeyCount },
    passwordResetToken: { create: tokenCreate },
  },
}));

vi.mock("../services/stripe-client.js", () => ({
  getStripe: () => ({ checkout: { sessions: { retrieve } } }),
}));

vi.mock("../services/auth.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../services/auth.js")>();
  return { ...orig, createSession };
});

vi.mock("../services/audit.js", () => ({ logEvent }));

import { registerAuthRoutes } from "./auth.js";

const SESSION_ID = "cs_test_a1b2c3d4e5f6g7h8i9j0";
const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const OWNER_ID = "22222222-2222-2222-2222-222222222222";
const OTHER_TENANT_ID = "33333333-3333-3333-3333-333333333333";

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function signupSession(overrides: Record<string, unknown> = {}) {
  return {
    id: SESSION_ID,
    object: "checkout.session",
    mode: "subscription",
    status: "complete",
    // A signup starts a trial; both "paid" and "no_payment_required" are
    // accepted, which one Stripe reports for it is not verified here.
    payment_status: "no_payment_required",
    created: nowSec() - 120,
    customer: "cus_123",
    metadata: {
      lumio_tenant_id: TENANT_ID,
      lumio_signup: "true",
      lumio_signup_user_id: OWNER_ID,
    },
    ...overrides,
  };
}

function tenantRow(overrides: Record<string, unknown> = {}) {
  return {
    id: TENANT_ID,
    status: "active",
    stripeCustomerId: "cus_123",
    ...overrides,
  };
}

function signupUser(overrides: Record<string, unknown> = {}) {
  return {
    id: OWNER_ID,
    tenantId: TENANT_ID,
    role: "owner",
    status: "active",
    totpEnabled: false,
    ...overrides,
  };
}

async function buildApp() {
  const app = Fastify();
  await app.register(cookie);
  app.decorateRequest("tenantId", null);
  await registerAuthRoutes(app);
  await app.ready();
  return app;
}

async function post(sessionId: string = SESSION_ID) {
  const app = await buildApp();
  const res = await app.inject({
    method: "POST",
    url: "/auth/checkout-login",
    payload: { sessionId },
  });
  await app.close();
  return res;
}

function expectNoLogin(res: { headers: Record<string, unknown> }) {
  expect(createSession).not.toHaveBeenCalled();
  expect(res.headers["set-cookie"]).toBeUndefined();
}

describe("POST /auth/checkout-login", () => {
  beforeEach(() => {
    retrieve.mockReset().mockResolvedValue(signupSession());
    tenantFindUnique.mockReset().mockResolvedValue(tenantRow());
    userFindUnique.mockReset().mockResolvedValue(signupUser());
    passkeyCount.mockReset().mockResolvedValue(0);
    tokenCreate.mockReset().mockResolvedValue({ id: "claim-1" });
    createSession.mockReset().mockResolvedValue({ token: "sess-token" });
    logEvent.mockReset().mockResolvedValue(undefined);
  });

  it("logs the owner in after a completed signup checkout and audits it", async () => {
    const res = await post();
    expect(res.statusCode).toBe(200);
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ userId: OWNER_ID })
    );
    expect(String(res.headers["set-cookie"])).toContain("sess-token");
    expect(logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        actorType: "user",
        actorId: OWNER_ID,
        action: "auth.login.checkout",
      })
    );
  });

  it("accepts a paid signup checkout as well", async () => {
    retrieve.mockResolvedValue(signupSession({ payment_status: "paid" }));
    const res = await post();
    expect(res.statusCode).toBe(200);
  });

  it("records the session as used, valid as long as the login window", async () => {
    const created = nowSec() - 120;
    retrieve.mockResolvedValue(signupSession({ created }));
    await post();
    expect(tokenCreate).toHaveBeenCalledTimes(1);
    const data = tokenCreate.mock.calls[0][0].data;
    expect(data.kind).toBe("checkout_login");
    expect(data.userId).toBe(OWNER_ID);
    expect(data.usedAt).toBeInstanceOf(Date);
    // Only a hash of the session id is stored, never the id itself.
    expect(data.tokenHash).not.toContain(SESSION_ID);
    expect(data.expiresAt.getTime()).toBe((created + 60 * 60) * 1000);
  });

  it("refuses a session id that was already used to log in", async () => {
    tokenCreate.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "test",
      })
    );
    const res = await post();
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("session_already_used");
    expectNoLogin(res);
  });

  it("uses the same hash for the same session id", async () => {
    await post();
    await post();
    const [a, b] = tokenCreate.mock.calls.map((c) => c[0].data.tokenHash);
    expect(a).toBe(b);
  });

  it("refuses a checkout that was not started by the public signup", async () => {
    // e.g. a session from POST /billing/subscription, which any logged-in
    // team member can create for the tenant
    retrieve.mockResolvedValue(
      signupSession({ metadata: { lumio_tenant_id: TENANT_ID } })
    );
    const res = await post();
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("session_not_eligible");
    expectNoLogin(res);
    expect(tokenCreate).not.toHaveBeenCalled();
  });

  it("refuses a checkout that is still open", async () => {
    retrieve.mockResolvedValue(
      signupSession({ status: "open", payment_status: "unpaid" })
    );
    const res = await post();
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("session_not_eligible");
    expectNoLogin(res);
  });

  it("refuses an expired checkout", async () => {
    retrieve.mockResolvedValue(signupSession({ status: "expired" }));
    const res = await post();
    expect(res.statusCode).toBe(403);
    expectNoLogin(res);
  });

  it("refuses a completed checkout whose payment is still outstanding", async () => {
    retrieve.mockResolvedValue(signupSession({ payment_status: "unpaid" }));
    const res = await post();
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("session_not_eligible");
    expectNoLogin(res);
  });

  it("refuses a checkout created more than an hour ago", async () => {
    retrieve.mockResolvedValue(
      signupSession({ created: nowSec() - 60 * 60 - 5 })
    );
    const res = await post();
    expect(res.statusCode).toBe(410);
    expect(res.json().error).toBe("session_expired");
    expectNoLogin(res);
    expect(tokenCreate).not.toHaveBeenCalled();
  });

  it("refuses when the owner has TOTP enabled", async () => {
    userFindUnique.mockResolvedValue(signupUser({ totpEnabled: true }));
    const res = await post();
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("two_factor_required");
    expectNoLogin(res);
    expect(tokenCreate).not.toHaveBeenCalled();
  });

  it("refuses when the owner has a passkey", async () => {
    passkeyCount.mockResolvedValue(1);
    const res = await post();
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("two_factor_required");
    expectNoLogin(res);
  });

  it("refuses when the customer does not belong to the tenant", async () => {
    retrieve.mockResolvedValue(signupSession({ customer: "cus_other" }));
    const res = await post();
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("customer_mismatch");
    expectNoLogin(res);
  });

  it("refuses when Stripe does not know the session", async () => {
    retrieve.mockRejectedValue(new Error("No such checkout.session"));
    const res = await post();
    expect(res.statusCode).toBe(404);
    expectNoLogin(res);
  });

  it("refuses a malformed session id", async () => {
    const res = await post("not-a-session");
    expect(res.statusCode).toBe(400);
    expect(retrieve).not.toHaveBeenCalled();
    expectNoLogin(res);
  });

  it("logs in the user who signed up, looked up by the id in the session", async () => {
    await post();
    expect(userFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: OWNER_ID } })
    );
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession.mock.calls[0][0].userId).toBe(OWNER_ID);
    expect(tokenCreate.mock.calls[0][0].data.userId).toBe(OWNER_ID);
  });

  it("checks the second factor of the user who signed up", async () => {
    await post();
    expect(passkeyCount).toHaveBeenCalledWith({ where: { userId: OWNER_ID } });
  });

  it("refuses a signup session without the signup user id", async () => {
    retrieve.mockResolvedValue(
      signupSession({
        metadata: { lumio_tenant_id: TENANT_ID, lumio_signup: "true" },
      })
    );
    const res = await post();
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("session_not_eligible");
    expectNoLogin(res);
    expect(userFindUnique).not.toHaveBeenCalled();
    expect(tokenCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["deleted", null],
    ["demoted to admin", signupUser({ role: "admin" })],
    ["demoted to member", signupUser({ role: "member" })],
    ["disabled", signupUser({ status: "disabled" })],
    ["in another tenant", signupUser({ tenantId: OTHER_TENANT_ID })],
  ])(
    "refuses when the user who signed up was %s, and logs in nobody else",
    async (_label, user) => {
      userFindUnique.mockResolvedValue(user);
      const res = await post();
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe("session_not_eligible");
      expectNoLogin(res);
      expect(tokenCreate).not.toHaveBeenCalled();
      expect(logEvent).not.toHaveBeenCalled();
    }
  );

  it("refuses a session without tenant metadata", async () => {
    retrieve.mockResolvedValue(signupSession({ metadata: {} }));
    const res = await post();
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("session_missing_metadata");
    expectNoLogin(res);
  });

  it("refuses a session without customer", async () => {
    retrieve.mockResolvedValue(signupSession({ customer: null }));
    const res = await post();
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("session_missing_metadata");
    expectNoLogin(res);
  });

  it("refuses when the tenant does not exist", async () => {
    tenantFindUnique.mockResolvedValue(null);
    const res = await post();
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe("tenant_not_found");
    expectNoLogin(res);
  });

  it.each(["suspended", "archived"])(
    "refuses when the tenant is %s, without cookie or audit entry",
    async (status) => {
      tenantFindUnique.mockResolvedValue(tenantRow({ status }));
      const res = await post();
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe("tenant_inactive");
      expectNoLogin(res);
      expect(tokenCreate).not.toHaveBeenCalled();
      expect(logEvent).not.toHaveBeenCalled();
    }
  );

  it("keeps the session claimed when creating the login fails", async () => {
    createSession.mockRejectedValue(new Error("db down"));
    const res = await post();
    expect(res.statusCode).toBe(500);
    expect(tokenCreate).toHaveBeenCalledTimes(1);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(logEvent).not.toHaveBeenCalled();
  });
});
