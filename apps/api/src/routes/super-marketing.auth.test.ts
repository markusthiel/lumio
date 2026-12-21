import Fastify, { type FastifyRequest } from "fastify";
import sensible from "@fastify/sensible";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Every route in registerSuperMarketingRoutes is super-admin only. No
 * handler may read or write anything before that check — in particular
 * the mail footer, which ends up in every mail the instance sends.
 */

const setInstanceSetting = vi.hoisted(() => vi.fn());
const readMailFooterSettings = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());
const systemConfigFindUnique = vi.hoisted(() => vi.fn());
const systemConfigUpsert = vi.hoisted(() => vi.fn());
const subscriptionCount = vi.hoisted(() => vi.fn());
const subscriptionUpdateMany = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    systemConfig: {
      findUnique: systemConfigFindUnique,
      upsert: systemConfigUpsert,
    },
    billingSubscription: {
      count: subscriptionCount,
      updateMany: subscriptionUpdateMany,
    },
  },
}));
vi.mock("../services/audit.js", () => ({ logEvent }));
vi.mock("../services/instance-settings.js", () => ({
  KEY_MAIL_FOOTER_TEXT: "mail_footer_text",
  KEY_MAIL_FOOTER_URL: "mail_footer_url",
  readMailFooterSettings,
  setInstanceSetting,
}));

import { registerSuperMarketingRoutes } from "./super-tenants.js";

const SUPER_ADMIN = {
  admin: { id: "sa1", email: "root@example.com", totpEnabled: true },
  session: { id: "s1" },
};

/** Mirrors plugins/super-admin.ts: a header stands in for the cookie. */
async function buildApp() {
  const app = Fastify();
  await app.register(sensible);
  app.decorateRequest("superAdmin", null);
  app.decorateRequest("requireSuperAdmin", function (this: FastifyRequest) {
    if (!this.superAdmin) {
      throw app.httpErrors.unauthorized("super-admin authentication required");
    }
    return this.superAdmin;
  });
  app.addHook("preHandler", async (req) => {
    if (req.headers["x-test-super"] === "1") {
      req.superAdmin = SUPER_ADMIN as never;
    }
  });
  await app.register(registerSuperMarketingRoutes);
  await app.ready();
  return app;
}

const AUTH = { "x-test-super": "1" };

beforeEach(() => {
  setInstanceSetting.mockReset().mockResolvedValue(undefined);
  readMailFooterSettings
    .mockReset()
    .mockResolvedValue({ text: "Studio", url: "https://example.com" });
  logEvent.mockReset().mockResolvedValue(undefined);
  systemConfigFindUnique.mockReset().mockResolvedValue(null);
  systemConfigUpsert.mockReset().mockResolvedValue({});
  subscriptionCount.mockReset().mockResolvedValue(0);
  subscriptionUpdateMany.mockReset().mockResolvedValue({ count: 1 });
});

describe("super marketing routes without a super-admin session", () => {
  it("PUT /super/mail-footer is rejected and stores nothing", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "PUT",
      url: "/super/mail-footer",
      payload: { text: "Phishing here", url: "https://evil.example" },
    });
    expect(res.statusCode).toBe(401);
    expect(setInstanceSetting).not.toHaveBeenCalled();
    expect(logEvent).not.toHaveBeenCalled();
  });

  it("GET /super/mail-footer is rejected and reads nothing", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/super/mail-footer" });
    expect(res.statusCode).toBe(401);
    expect(readMailFooterSettings).not.toHaveBeenCalled();
  });

  it("PUT /super/mail-footer with an invalid body still answers 401, not 400", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "PUT",
      url: "/super/mail-footer",
      payload: { text: 42 },
    });
    expect(res.statusCode).toBe(401);
  });

  it("the marketing config and per-tenant override stay protected", async () => {
    const app = await buildApp();
    const get = await app.inject({ method: "GET", url: "/super/marketing-config" });
    const put = await app.inject({
      method: "PUT",
      url: "/super/marketing-config",
      payload: { globalEnabled: false },
    });
    const override = await app.inject({
      method: "PUT",
      url: "/super/tenants/t1/marketing-emails",
      payload: { enabled: false },
    });
    expect([get.statusCode, put.statusCode, override.statusCode]).toEqual([
      401, 401, 401,
    ]);
    expect(systemConfigFindUnique).not.toHaveBeenCalled();
    expect(systemConfigUpsert).not.toHaveBeenCalled();
    expect(subscriptionUpdateMany).not.toHaveBeenCalled();
  });
});

describe("super marketing routes with a super-admin session", () => {
  it("GET /super/mail-footer returns the current settings", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "GET",
      url: "/super/mail-footer",
      headers: AUTH,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ text: "Studio", url: "https://example.com" });
  });

  it("PUT /super/mail-footer stores the settings and audits the change", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "PUT",
      url: "/super/mail-footer",
      headers: AUTH,
      payload: { text: "Studio Müller", url: "https://studio.example" },
    });
    expect(res.statusCode).toBe(200);
    expect(setInstanceSetting).toHaveBeenCalledWith("mail_footer_text", "Studio Müller");
    expect(setInstanceSetting).toHaveBeenCalledWith(
      "mail_footer_url",
      "https://studio.example",
    );
    expect(logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: "sa1", action: "super.mail_footer.update" }),
    );
  });
});
