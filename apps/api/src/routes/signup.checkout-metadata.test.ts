import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The signup checkout carries the id of the user who signed up, so that
 * POST /auth/checkout-login can log in exactly that user and nobody else.
 */

const sessionsCreate = vi.hoisted(() => vi.fn());
const tx = vi.hoisted(() => ({
  tenant: { create: vi.fn() },
  user: { create: vi.fn() },
  billingSubscription: { create: vi.fn() },
}));

vi.mock("../db.js", () => ({
  prisma: {
    user: { findFirst: vi.fn().mockResolvedValue(null) },
    billingPlan: {
      findUnique: vi.fn().mockResolvedValue({
        id: "plan-1",
        stripePriceIdMonthly: "price_m",
        stripePriceIdYearly: "price_y",
      }),
    },
    tenant: {
      findUnique: vi.fn().mockResolvedValue(null),
      update: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    },
    $transaction: vi.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
  },
}));
vi.mock("../services/stripe-client.js", () => ({
  isStripeEnabled: () => true,
  getStripe: () => ({
    customers: { create: vi.fn().mockResolvedValue({ id: "cus_1" }), del: vi.fn().mockResolvedValue({}) },
    checkout: { sessions: { create: sessionsCreate } },
  }),
}));
vi.mock("../services/turnstile.js", () => ({
  verifyTurnstile: vi.fn().mockResolvedValue(true),
}));
vi.mock("../services/notifier.js", () => ({
  sendWelcomeMail: vi.fn(),
  notifySuperAdminsNewTenant: vi.fn(),
}));
vi.mock("../services/auth.js", () => ({
  hashPassword: vi.fn().mockResolvedValue("hash"),
  createSession: vi.fn().mockResolvedValue({ token: "t" }),
}));

import { registerSignupRoutes } from "./signup.js";

describe("POST /signup checkout metadata", () => {
  beforeEach(() => {
    tx.tenant.create.mockResolvedValue({ id: "tenant-1" });
    tx.user.create.mockResolvedValue({ id: "user-1" });
    tx.billingSubscription.create.mockResolvedValue({});
    sessionsCreate.mockReset().mockResolvedValue({ id: "cs_test_1", url: "https://x" });
  });

  const signup = async () => {
    const app = Fastify();
    await app.register(cookie);
    await registerSignupRoutes(app);
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/signup",
      payload: {
        email: "owner@example.com",
        password: "longpassword1",
        studioName: "Studio",
        slug: "studio-test",
      },
    });
    await app.close();
    return res;
  };

  it("stores the signup user's id in the checkout session metadata", async () => {
    const res = await signup();
    expect(res.statusCode).toBe(200);
    expect(sessionsCreate).toHaveBeenCalledTimes(1);
    expect(sessionsCreate.mock.calls[0][0].metadata).toEqual({
      lumio_tenant_id: "tenant-1",
      lumio_signup: "true",
      lumio_signup_user_id: "user-1",
    });
  });

  it("does not show the visitor Stripe's text", async () => {
    sessionsCreate.mockRejectedValue(
      Object.assign(new Error("The key sk_x has no access to acct_x"), {
        statusCode: 403,
        code: "account_invalid",
      })
    );
    const res = await signup();
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("account_invalid");
    expect(res.body).not.toMatch(/sk_x|acct_x/);
  });
});
