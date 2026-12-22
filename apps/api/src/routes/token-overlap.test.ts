import Fastify from "fastify";
import sensible from "@fastify/sensible";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Routes that mail a link check the account first and create the token
 * later. If the password, the address or the status changes in between, no
 * link may be created: the change has already closed the open links and
 * would miss this one.
 */

const USER = vi.hoisted(() => ({
  id: "00000000-0000-4000-8000-000000000001",
  tenantId: "t1",
  email: "a@example.com",
  name: "A",
  status: "active",
  passwordHash: "h1",
  tenant: { name: "Studio", displayName: null, slug: "studio", status: "active" },
}));
/** The row as the locked read finds it. */
const locked = vi.hoisted(() => ({ row: {} as Record<string, unknown> }));
const create = vi.hoisted(() => vi.fn());
const sendMail = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => {
  const prisma: Record<string, unknown> = {
    user: {
      findFirst: vi.fn(async () => USER),
      findUnique: vi.fn(async ({ where }) =>
        where.id || where.tenantId_email?.email === USER.email ? USER : null
      ),
      findMany: vi.fn(async () => [USER]),
    },
    passwordResetToken: { updateMany: vi.fn(), create },
    $queryRaw: vi.fn(async () => [locked.row]),
  };
  prisma.$transaction = vi.fn(async (cb: (tx: unknown) => unknown) => cb(prisma));
  return { prisma };
});
vi.mock("../services/auth.js", () => ({
  verifyPassword: vi.fn().mockResolvedValue(true),
  hashPassword: vi.fn(),
}));
vi.mock("../services/mail.js", async (orig) => ({
  ...(await orig<typeof import("../services/mail.js")>()),
  sendMail,
}));
vi.mock("../services/mail-i18n.js", async (orig) => ({
  ...(await orig<typeof import("../services/mail-i18n.js")>()),
  userMailLocale: vi.fn().mockResolvedValue("en"),
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/second-factor-limit.js", () => ({}));

import { registerAccountRoutes } from "./account.js";
import { registerAuthRoutes } from "./auth.js";
import { registerSuperTenantRoutes } from "./super-tenants.js";

async function post(url: string, payload: object, tenantId = "t1") {
  const app = Fastify();
  await app.register(sensible);
  app.decorateRequest("tenantId", tenantId);
  app.decorateRequest("session", null);
  app.decorateRequest("requireAuth", () => ({ user: USER, session: { id: "s1" } }));
  app.decorateRequest("requireSuperAdmin", () => ({
    admin: { id: "sa1", email: "sa@example.com", displayName: "SA" },
  }));
  await registerAuthRoutes(app);
  await registerAccountRoutes(app);
  await registerSuperTenantRoutes(app);
  const res = await app.inject({ method: "POST", url, payload });
  // forgot-password works on after its answer.
  await new Promise((r) => setTimeout(r, 20));
  await app.close();
  return res;
}

beforeEach(() => {
  locked.row = { status: "active", email: USER.email, passwordHash: "h1" };
  create.mockReset().mockResolvedValue({ id: "tok1" });
  sendMail.mockReset().mockResolvedValue(true);
});

const emailChange = () =>
  post("/account/email-change", { currentPassword: "pw", newEmail: "new@example.com" });

describe("POST /account/email-change", () => {
  it("creates the link while the verified password is still the current one", async () => {
    expect((await emailChange()).statusCode).toBe(200);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the password was changed", { passwordHash: "h2" }],
    ["the user was disabled", { status: "disabled" }],
  ])("answers 401 when %s meanwhile", async (_name, change) => {
    Object.assign(locked.row, change);
    const res = await emailChange();
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe("wrong_current_password");
    expect(create).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
  });
});

describe.each([
  ["forgot-password (studio)", "/auth/forgot-password", { email: USER.email }, "t1", 200],
  ["forgot-password (apex)", "/auth/forgot-password", { email: USER.email }, "", 200],
  ["super admin reset", `/super/users/${USER.id}/password-reset`, {}, "t1", 404],
  ["owner reset", "/super/tenants/t1/owner-password-reset", { userId: USER.id }, "t1", 404],
])("%s", (_name, url, payload, tenantId, refused) => {
  it("mails a link for the unchanged account", async () => {
    expect((await post(url, payload, tenantId)).statusCode).toBe(200);
    expect(create).toHaveBeenCalledTimes(1);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["disabled", { status: "disabled" }],
    ["moved to another address", { email: "b@example.com" }],
  ])("mails nothing when the user was %s meanwhile", async (_n, change) => {
    Object.assign(locked.row, change);
    expect((await post(url, payload, tenantId)).statusCode).toBe(refused);
    expect(create).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
  });
});
