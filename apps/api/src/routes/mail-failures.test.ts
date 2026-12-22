import Fastify from "fastify";
import sensible from "@fastify/sensible";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * sendMail() never throws; it returns false when the mail did not go out
 * (SMTP error, or no SMTP configured). Routes that tell the caller whether a
 * mail was sent have to use that value: otherwise the studio shows "sent"
 * and the setup link to pass on by hand never appears.
 */

const sendMail = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());
const deleteTokens = vi.hoisted(() => vi.fn());
const tenantUpdate = vi.hoisted(() => vi.fn());
const tenantStatus = vi.hoisted(() => ({ value: "active" }));
const user = vi.hoisted(() => ({
  id: "00000000-0000-4000-8000-000000000001",
  tenantId: "t1",
  email: "old@example.com",
  name: "A",
  role: "member",
  status: "invited",
  passwordHash: "hash",
  tenant: { name: "Studio", displayName: null, slug: "studio" },
}));

vi.mock("../db.js", () => {
  const tenant = {
    id: "t1",
    slug: "studio",
    name: "Studio",
    get status() {
      return tenantStatus.value;
    },
    users: [{ id: "o1", email: "o@example.com", name: "O", locale: "en" }],
  };
  const prisma: Record<string, unknown> = {
    user: {
      findFirst: vi.fn(async () => user),
      findUnique: vi.fn(async ({ where }) => (where.id ? user : null)),
      create: vi.fn(async ({ data }) => ({ ...user, ...data })),
    },
    tenant: {
      findUnique: vi.fn(async ({ where }) => (where.id ? tenant : null)),
      findFirst: vi.fn(async () => null),
      create: vi.fn(async () => tenant),
      update: tenantUpdate,
    },
    passwordResetToken: { create: vi.fn(), deleteMany: deleteTokens },
  };
  prisma.$transaction = vi.fn(async (cb: (tx: unknown) => unknown) => cb(prisma));
  return { prisma };
});
vi.mock("../services/mail.js", async (orig) => ({
  ...(await orig<typeof import("../services/mail.js")>()),
  sendMail,
}));
vi.mock("../services/mail-i18n.js", async (orig) => ({
  ...(await orig<typeof import("../services/mail-i18n.js")>()),
  userMailLocale: vi.fn().mockResolvedValue("en"),
}));
vi.mock("../services/auth.js", () => ({
  hashPassword: vi.fn().mockResolvedValue("hash"),
  verifyPassword: vi.fn().mockResolvedValue(true),
}));
vi.mock("../services/setupToken.js", async (orig) => ({
  ...(await orig<typeof import("../services/setupToken.js")>()),
  createSetupToken: vi.fn().mockResolvedValue({ token: "tok", tokenId: "id", expiresAt: new Date(0) }),
  createSetupTokenIf: vi.fn().mockResolvedValue({ token: "tok", tokenId: "id", expiresAt: new Date(0) }),
}));
vi.mock("../services/outbound-mail-gate.js", () => ({
  canSendExternalMail: vi.fn().mockResolvedValue(true),
}));
vi.mock("../services/audit.js", () => ({ logEvent }));
vi.mock("../services/export-service.js", () => ({
  createExport: vi.fn().mockResolvedValue({ exportId: "ex1", itemCount: 1, token: "dl" }),
}));

import { registerAccountRoutes } from "./account.js";
import { registerBroadcastRoutes } from "./broadcasts.js";
import { registerSuperTenantRoutes } from "./super-tenants.js";
import { registerTeamRoutes } from "./team.js";

async function post(url: string, payload: object = {}) {
  const app = Fastify();
  await app.register(sensible);
  app.decorateRequest("tenantId", "t1");
  const session = () => ({
    user: { id: "me", tenantId: "t1", role: "owner", name: "Me", email: "me@example.com" },
  });
  app.decorateRequest("requireAuth", session);
  app.decorateRequest("requireNotImpersonated", session);
  app.decorateRequest("requireSuperAdmin", () => ({
    admin: { id: "sa1", email: "sa@example.com", displayName: "SA" },
  }));
  await registerAccountRoutes(app);
  await registerTeamRoutes(app);
  await registerSuperTenantRoutes(app);
  await registerBroadcastRoutes(app);
  const res = await app.inject({ method: "POST", url, payload });
  await app.close();
  return res;
}

const person = { email: "new@example.com", name: "New" };
const audited = (action: string) =>
  logEvent.mock.calls.map((c) => c[0]).find((e) => e.action === action);

beforeEach(() => {
  vi.clearAllMocks();
  tenantStatus.value = "active";
  tenantUpdate.mockResolvedValue({ id: "t1", archiveScheduledAt: new Date(0) });
});

describe.each([
  { sent: true, name: "mail sent" },
  { sent: false, name: "mail not sent" },
])("$name", ({ sent }) => {
  beforeEach(() => sendMail.mockResolvedValue(sent));

  it.each([
    ["/team", person],
    [`/team/${user.id}/resend`, {}],
  ])("POST %s returns the setup link only when the mail failed", async (url, payload) => {
    user.status = "invited";
    const res = await post(url, payload);
    expect(res.statusCode).toBeLessThan(300);
    expect(res.json().mailSent).toBe(sent);
    expect(!!res.json().setupUrl).toBe(!sent);
  });

  it.each([
    ["/super/tenants", { slug: "new-studio", name: "New", ownerEmail: "n@example.com", ownerName: "N" }],
    ["/super/tenants/t1/owners", person],
    ["/super/tenants/t1/users", person],
  ])("POST %s reports it", async (url, payload) => {
    const res = await post(url, payload);
    expect(res.statusCode).toBe(201);
    expect(res.json().setup.mailSent).toBe(sent);
  });

  it.each([
    [`/super/users/${user.id}/password-reset`, {}],
    ["/super/tenants/t1/owner-password-reset", { userId: user.id }],
  ])("POST %s reports it next to the reset link", async (url, payload) => {
    const res = await post(url, payload);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ mailSent: sent, resetUrl: expect.any(String) });
  });

  it.each([
    [`/super/users/${user.id}/email`, { subject: "S", body: "B" }, "super.user.email"],
    ["/super/broadcasts/test-send", { subject: "S", bodyMarkdown: "B" }, "super.broadcast.test_send"],
  ])("POST %s fails when its only purpose failed", async (url, payload, action) => {
    const res = await post(url, payload);
    expect(res.statusCode).toBe(sent ? 200 : 502);
    if (!sent) expect(res.json().error).toBe("email_not_sent");
    expect(!!audited(action)).toBe(sent);
  });

  it("POST /account/email-change drops the request when the link did not go out", async () => {
    const res = await post("/account/email-change", {
      currentPassword: "pw",
      newEmail: "new@example.com",
    });
    expect(res.statusCode).toBe(sent ? 200 : 502);
    if (!sent) expect(res.json().error).toBe("mail_send_failed");
    expect(deleteTokens).toHaveBeenCalledTimes(sent ? 0 : 1);
    expect(!!audited("account.email_change_requested")).toBe(sent);
    // Neither does the old address hear of a change that cannot happen.
    expect(sendMail).toHaveBeenCalledTimes(sent ? 2 : 1);
  });

  it("scheduling an archive counts only owners who were mailed", async () => {
    const res = await post("/super/tenants/t1/schedule-archive");
    expect(res.statusCode).toBe(200);
    expect(audited("super.tenant.schedule_archive").payload.ownersMailed).toBe(sent ? 1 : 0);
  });
  it("the export of an archived studio counts only owners who were mailed", async () => {
    tenantStatus.value = "archived";
    const res = await post("/super/tenants/t1/export");
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ mailsSent: sent ? 1 : 0, ownersTotal: 1 });
    expect(audited("super.tenant.export").payload).toMatchObject({
      mailsSent: sent ? 1 : 0,
      mailsTo: ["o@example.com"],
    });
  });
});
