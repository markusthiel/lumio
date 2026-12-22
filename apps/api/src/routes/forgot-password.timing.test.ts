import Fastify from "fastify";
import sensible from "@fastify/sensible";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /auth/forgot-password must not reveal whether an address has an
 * account. The answer is always the same 200, and it is sent before the
 * lookup, the token and the mail, so its timing says nothing either.
 */

const findUnique = vi.hoisted(() => vi.fn());
const findMany = vi.hoisted(() => vi.fn());
const createSetupTokenIf = vi.hoisted(() => vi.fn());
const sendMail = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({ prisma: { user: { findUnique, findMany } } }));
vi.mock("../services/setupToken.js", () => ({
  createSetupTokenIf,
  buildResetUrl: vi.fn().mockReturnValue("https://x/reset"),
}));
vi.mock("../services/mail.js", () => ({
  sendMail,
  tmplPasswordReset: vi.fn().mockReturnValue({}),
}));
vi.mock("../services/mail-i18n.js", () => ({
  userMailLocale: vi.fn().mockResolvedValue("en"),
}));
vi.mock("../services/audit.js", () => ({ logEvent }));
vi.mock("../services/auth.js", () => ({}));
vi.mock("../services/notifier.js", () => ({}));
vi.mock("../services/stripe-client.js", () => ({}));
vi.mock("../services/storage.js", () => ({}));
vi.mock("../services/branding.js", () => ({}));
vi.mock("../services/webauthn.js", () => ({}));
vi.mock("../services/totp.js", () => ({}));

import { registerAuthRoutes } from "./auth.js";

const USER = {
  id: "u1",
  tenantId: "t1",
  email: "a@example.com",
  name: "A",
  status: "active",
  tenant: { name: "Studio", displayName: null, status: "active" },
};
const never = () => new Promise<never>(() => {});

async function request(tenantId: string) {
  const app = Fastify();
  await app.register(sensible);
  app.decorateRequest("tenantId", tenantId);
  await registerAuthRoutes(app);
  return app.inject({
    method: "POST",
    url: "/auth/forgot-password",
    payload: { email: "a@example.com" },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  findUnique.mockResolvedValue(USER);
  findMany.mockResolvedValue([USER, { ...USER, id: "u2" }]);
  createSetupTokenIf.mockResolvedValue({ token: "t" });
  sendMail.mockResolvedValue(true);
});

describe.each([
  { branch: "studio address", tenantId: "t1", lookup: findUnique },
  { branch: "apex address", tenantId: "", lookup: findMany },
])("forgot-password on the $branch", ({ tenantId, lookup }) => {
  it.each([
    ["the lookup", lookup],
    ["the token", createSetupTokenIf],
    ["the mail", sendMail],
  ])("answers without waiting for %s", async (_name, slow) => {
    slow.mockImplementation(never);
    const res = await request(tenantId);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  }, 2000);

  it("still sends the mail and writes the audit entry", async () => {
    await request(tenantId);
    await vi.waitFor(() =>
      expect(logEvent).toHaveBeenCalledWith(
        expect.objectContaining({ action: "auth.password_reset_requested", actorId: "u1" })
      )
    );
    expect(sendMail).toHaveBeenCalled();
  });

  it("answers the same and stays up when the background work fails", async () => {
    lookup.mockRejectedValue(new Error("db down"));
    expect((await request(tenantId)).statusCode).toBe(200);
    lookup.mockResolvedValue(tenantId ? USER : [USER]);
    createSetupTokenIf.mockRejectedValue(new Error("db down"));
    expect((await request(tenantId)).statusCode).toBe(200);
    // An unhandled rejection would fail this test run.
    await new Promise((r) => setTimeout(r, 20));
  });
});
