import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The tenant appearance fields (studio/login/e-mail logos, favicon, login
 * background) hold storage keys under t/<tenant>/. A stored http(s) URL or a
 * key in another tenant's prefix must be treated as "no asset": never handed
 * to the client, never presigned, and the public e-mail logo route must never
 * redirect to it.
 */

const tenantFindUnique = vi.hoisted(() => vi.fn());
const tenantUpdate = vi.hoisted(() => vi.fn());
const presignGet = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: { tenant: { findUnique: tenantFindUnique, update: tenantUpdate } },
}));
vi.mock("../services/storage.js", () => ({
  presignGet,
  presignPut: vi.fn(),
  deleteObject: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../services/queue.js", () => ({
  enqueue: vi.fn().mockResolvedValue(undefined),
  Queues: { FILE_PROCESSING: "file_processing" },
}));

import { registerAppearanceRoutes } from "./appearance.js";

const T = "11111111-2222-4333-8444-555555555555";
const OWN_KEY = `t/${T}/appearance/emailLogo-abc.webp`;
const FOREIGN_KEY = "t/99999999-2222-4333-8444-555555555555/g/g1/orig/secret.jpg";
const EXTERNAL_URL = "https://evil.example/track.png";

const KEY_FIELDS = [
  "studioLogoKey",
  "studioLogoLightKey",
  "studioFaviconKey",
  "loginLogoKey",
  "loginBackgroundKey",
  "emailLogoKey",
] as const;
const URL_FIELDS = [
  "studioLogoUrl",
  "studioLogoLightUrl",
  "studioFaviconUrl",
  "loginLogoUrl",
  "loginBackgroundUrl",
  "emailLogoUrl",
] as const;

function appearanceRow(value: string | null) {
  const row: Record<string, unknown> = {
    studioAccentColor: null,
    studioTheme: "dark",
    loginGreeting: null,
    loginAccentColor: null,
    loginLayout: "centered",
    loginOverlayColor: null,
    loginOverlayBlur: null,
    mailLogoPosition: "left",
    mailHeaderStyle: "line",
  };
  for (const f of KEY_FIELDS) row[f] = value;
  return row;
}

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", T);
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: T, role: "owner" } };
  });
  await registerAppearanceRoutes(app);
  await app.ready();
  return app;
}

beforeEach(() => {
  tenantFindUnique.mockReset();
  tenantUpdate.mockReset();
  presignGet.mockReset().mockImplementation(async ({ key }: { key: string }) => `signed:${key}`);
});

describe("GET /studio/appearance", () => {
  it("returns null instead of a stored external URL", async () => {
    tenantFindUnique.mockResolvedValue(appearanceRow(EXTERNAL_URL));
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/studio/appearance" });
    expect(res.statusCode).toBe(200);
    for (const f of URL_FIELDS) expect(res.json().appearance[f]).toBeNull();
    expect(presignGet).not.toHaveBeenCalled();
    await app.close();
  });

  it("does not presign a key in another tenant's prefix", async () => {
    tenantFindUnique.mockResolvedValue(appearanceRow(FOREIGN_KEY));
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/studio/appearance" });
    expect(res.statusCode).toBe(200);
    for (const f of URL_FIELDS) expect(res.json().appearance[f]).toBeNull();
    expect(presignGet).not.toHaveBeenCalled();
    await app.close();
  });

  it("still presigns the tenant's own keys", async () => {
    tenantFindUnique.mockResolvedValue(appearanceRow(OWN_KEY));
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/studio/appearance" });
    expect(res.statusCode).toBe(200);
    for (const f of URL_FIELDS) expect(res.json().appearance[f]).toBe(`signed:${OWN_KEY}`);
    await app.close();
  });
});

describe("POST /studio/appearance/assets/complete", () => {
  it("refuses a key that climbs out of the appearance prefix", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/studio/appearance/assets/complete",
      payload: {
        kind: "emailLogo",
        key: `t/${T}/appearance/../../99999999-2222-4333-8444-555555555555/g/g1/orig/a.jpg`,
      },
    });
    expect(res.statusCode).toBe(403);
    expect(tenantUpdate).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("GET /public/email-logo/:tenantId", () => {
  it("does not redirect to a stored external URL", async () => {
    tenantFindUnique.mockResolvedValue({ emailLogoKey: EXTERNAL_URL });
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: `/public/email-logo/${T}` });
    expect(res.statusCode).toBe(404);
    expect(res.headers.location).toBeUndefined();
    expect(presignGet).not.toHaveBeenCalled();
    await app.close();
  });

  it("does not presign a key in another tenant's prefix", async () => {
    tenantFindUnique.mockResolvedValue({ emailLogoKey: FOREIGN_KEY });
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: `/public/email-logo/${T}` });
    expect(res.statusCode).toBe(404);
    expect(res.headers.location).toBeUndefined();
    expect(presignGet).not.toHaveBeenCalled();
    await app.close();
  });

  it("still redirects to a presigned URL for the tenant's own key", async () => {
    tenantFindUnique.mockResolvedValue({ emailLogoKey: OWN_KEY });
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: `/public/email-logo/${T}` });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`signed:${OWN_KEY}`);
    await app.close();
  });
});
