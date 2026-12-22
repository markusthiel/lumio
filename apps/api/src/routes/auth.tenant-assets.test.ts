import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GET /auth/tenant-context (public login page) and GET /auth/me (studio
 * shell) hand out the tenant's login and studio logos. Those fields hold
 * storage keys under t/<tenant>/; a stored http(s) URL or a key in another
 * tenant's prefix must come back as null, not passed through or presigned.
 */

const tenantFindUnique = vi.hoisted(() => vi.fn());
const presignGet = vi.hoisted(() => vi.fn());

vi.mock("../config.js", () => ({
  config: { DEPLOYMENT_MODE: "single", PUBLIC_URL: "http://localhost:3000" },
}));
vi.mock("../db.js", () => ({
  prisma: {
    tenant: { findUnique: tenantFindUnique },
    superAdmin: { findUnique: vi.fn() },
  },
}));
vi.mock("../services/storage.js", () => ({ presignGet }));
vi.mock("../services/auth.js", () => ({
  createSession: vi.fn(),
  deleteSession: vi.fn(),
  hashPassword: vi.fn(),
  verifyPassword: vi.fn(),
}));
vi.mock("../plugins/auth.js", () => ({ SESSION_COOKIE: "lumio_session" }));
vi.mock("../services/setupToken.js", () => ({
  claimSetupToken: vi.fn(),
  lookupSetupToken: vi.fn(),
  createSetupToken: vi.fn(),
  buildResetUrl: vi.fn(),
}));
vi.mock("../services/mail.js", () => ({
  sendMail: vi.fn(),
  tmplPasswordReset: vi.fn(),
  tmplImpersonationNotice: vi.fn(),
}));
vi.mock("../services/loginChallenge.js", () => ({
  createLoginChallenge: vi.fn(),
  verifyLoginChallenge: vi.fn(),
}));
vi.mock("../services/second-factor-limit.js", () => ({}));
vi.mock("../services/totp.js", () => ({
  setupTotp: vi.fn(),
  activateTotp: vi.fn(),
  disableTotp: vi.fn(),
  verifyTotpForUser: vi.fn(),
  backupCodeCount: vi.fn().mockResolvedValue(0),
}));
vi.mock("../services/webauthn.js", () => ({
  startRegistration: vi.fn(),
  finishRegistration: vi.fn(),
  startAuthentication: vi.fn(),
  finishAuthentication: vi.fn(),
  listCredentials: vi.fn(),
  deleteCredential: vi.fn(),
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/notifier.js", () => ({ notifyTeamMemberJoined: vi.fn() }));
vi.mock("../services/feature-flags.js", () => ({
  getEffectiveFlags: vi.fn().mockResolvedValue(new Map()),
}));
vi.mock("../services/stripe-client.js", () => ({ getStripe: vi.fn() }));
vi.mock("../services/mail-i18n.js", () => ({
  userMailLocale: vi.fn(),
  normalizeLocale: vi.fn(),
}));
vi.mock("../services/branding.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/branding.js")>()),
  resolveTenantBranding: vi.fn().mockResolvedValue(null),
}));

import { registerAuthRoutes } from "./auth.js";

const T = "11111111-2222-4333-8444-555555555555";
const OWN_KEY = `t/${T}/appearance/loginLogo-abc.webp`;
const FOREIGN_KEY = "t/99999999-2222-4333-8444-555555555555/g/g1/orig/secret.jpg";
const EXTERNAL_URL = "https://evil.example/track.png";

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", T);
  app.decorateRequest("session", null);
  app.addHook("onRequest", async (req) => {
    (req as unknown as { session: unknown }).session = {
      user: {
        id: "u1",
        email: "owner@example.com",
        name: null,
        role: "owner",
        tenantId: T,
        totpEnabled: false,
      },
      isImpersonated: false,
      session: { impersonatedBySuperAdminId: null, expiresAt: new Date() },
    };
  });
  await registerAuthRoutes(app);
  await app.ready();
  return app;
}

function tenantRow(value: string | null) {
  return {
    id: T,
    name: "Studio",
    displayName: null,
    slug: "studio",
    status: "active",
    archiveScheduledAt: null,
    loginLogoKey: value,
    loginBackgroundKey: value,
    loginGreeting: null,
    loginAccentColor: null,
    loginLayout: "centered",
    loginOverlayColor: null,
    loginOverlayBlur: null,
    studioAccentColor: null,
    studioTheme: "dark",
    studioLogoKey: value,
    studioLogoLightKey: value,
    studioFaviconKey: value,
  };
}

beforeEach(() => {
  tenantFindUnique.mockReset();
  presignGet.mockReset().mockImplementation(async ({ key }: { key: string }) => `signed:${key}`);
});

describe("GET /auth/tenant-context", () => {
  for (const [label, value] of [
    ["a stored external URL", EXTERNAL_URL],
    ["a key in another tenant's prefix", FOREIGN_KEY],
  ] as const) {
    it(`returns null login assets for ${label}`, async () => {
      tenantFindUnique.mockResolvedValue(tenantRow(value));
      const app = await buildApp();
      const res = await app.inject({ method: "GET", url: "/auth/tenant-context" });
      expect(res.statusCode).toBe(200);
      expect(res.json().login.logoUrl).toBeNull();
      expect(res.json().login.backgroundUrl).toBeNull();
      expect(presignGet).not.toHaveBeenCalled();
      await app.close();
    });
  }

  it("still presigns the tenant's own keys", async () => {
    tenantFindUnique.mockResolvedValue(tenantRow(OWN_KEY));
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/auth/tenant-context" });
    expect(res.json().login.logoUrl).toBe(`signed:${OWN_KEY}`);
    expect(res.json().login.backgroundUrl).toBe(`signed:${OWN_KEY}`);
    await app.close();
  });
});

describe("GET /auth/me", () => {
  for (const [label, value] of [
    ["a stored external URL", EXTERNAL_URL],
    ["a key in another tenant's prefix", FOREIGN_KEY],
  ] as const) {
    it(`returns null studio assets for ${label}`, async () => {
      tenantFindUnique.mockResolvedValue(tenantRow(value));
      const app = await buildApp();
      const res = await app.inject({ method: "GET", url: "/auth/me" });
      expect(res.statusCode).toBe(200);
      expect(res.json().studioLogoUrl).toBeNull();
      expect(res.json().studioLogoLightUrl).toBeNull();
      expect(res.json().studioFaviconUrl).toBeNull();
      expect(presignGet).not.toHaveBeenCalled();
      await app.close();
    });
  }

  it("still presigns the tenant's own keys", async () => {
    tenantFindUnique.mockResolvedValue(tenantRow(OWN_KEY));
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/auth/me" });
    expect(res.json().studioLogoUrl).toBe(`signed:${OWN_KEY}`);
    expect(res.json().studioLogoLightUrl).toBe(`signed:${OWN_KEY}`);
    expect(res.json().studioFaviconUrl).toBe(`signed:${OWN_KEY}`);
    await app.close();
  });
});
