import cookie from "@fastify/cookie";
import Fastify, { type RouteOptions } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The unlock cookie of a password-protected upload link: signed, and only
 * good for this link, until it expires, and for the password it was issued
 * against.
 */
const h = vi.hoisted(() => ({ link: {} as Record<string, unknown> }));

vi.mock("../db.js", () => ({
  prisma: {
    uploadLink: { findUnique: async () => h.link },
    gallery: { findUnique: async () => ({ title: "G", slug: "g" }) },
    file: { findFirst: async () => null },
  },
}));
vi.mock("../services/feature-flags.js", () => ({ isFeatureEnabled: async () => true }));
vi.mock("../services/auth.js", () => ({
  hashPassword: async (p: string) => `hash:${p}`,
  verifyPassword: async (hash: string, p: string) => hash === `hash:${p}`,
}));

import { registerUploadLinkRoutes } from "./upload-links.js";

const LINK_ID = "11111111-1111-4111-8111-111111111111";
const FILE_ID = "22222222-2222-4222-8222-222222222222";
const COOKIE = `lumio_upload_${LINK_ID.replace(/-/g, "")}`;

const routes: RouteOptions[] = [];
async function buildApp() {
  const app = Fastify();
  app.addHook("onRoute", (r) => void routes.push(r));
  await app.register(cookie, { secret: "s".repeat(32) });
  app.decorateRequest("tenantId", "t1");
  await registerUploadLinkRoutes(app);
  await app.ready();
  return app;
}
type App = Awaited<ReturnType<typeof buildApp>>;

async function unlock(app: App, password = "secret") {
  const res = await app.inject({ method: "POST", url: "/u/tok/unlock", payload: { password } });
  return { res, value: res.cookies.find((c) => c.name === COOKIE)?.value ?? "" };
}

/** Whether each route that needs the password lets this cookie in. */
async function letsIn(app: App, value: string) {
  const cookies = { [COOKIE]: value };
  const meta = await app.inject({ method: "GET", url: "/u/tok", cookies });
  const post = async (url: string, payload: object) =>
    (await app.inject({ method: "POST", url, payload, cookies })).statusCode !== 401;
  return {
    meta: meta.json().unlocked as boolean,
    // An invalid body: past the password check it is something else than 401.
    init: await post("/u/tok/uploads/init", {}),
    complete: await post("/u/tok/uploads/complete", { fileId: FILE_ID }),
    resign: await post(`/u/tok/uploads/${FILE_ID}/resign`, {}),
  };
}
const ALL = { meta: true, init: true, complete: true, resign: true };
const NONE = { meta: false, init: false, complete: false, resign: false };

beforeEach(() => {
  vi.useRealTimers();
  h.link = {
    id: LINK_ID,
    token: "tok",
    label: "L",
    active: true,
    passwordHash: "hash:secret",
    expiresAt: null,
    maxFiles: null,
    maxBytesTotal: null,
    maxFileBytes: null,
    uploadCount: 0,
    bytesUploaded: 0n,
    galleryId: "g1",
    gallery: {
      id: "g1",
      tenantId: "t1",
      status: "live",
      tenant: { maxUploadMib: null, uploadAllowedKinds: null, status: "active" },
    },
  };
});

describe("unlock cookie of an upload link", () => {
  it("opens every route after the right password", async () => {
    const app = await buildApp();
    const { res, value } = await unlock(app);
    expect(res.statusCode).toBe(200);
    expect(await letsIn(app, value)).toEqual(ALL);
  });

  it("is not set after a wrong password", async () => {
    const { res, value } = await unlock(await buildApp(), "wrong");
    expect(res.statusCode).toBe(401);
    expect(value).toBe("");
  });

  it("cannot be made up, and the constant value of older versions is refused", async () => {
    const app = await buildApp();
    expect(await letsIn(app, "ok")).toEqual(NONE);
    const { value } = await unlock(app);
    expect(await letsIn(app, `${value.slice(0, -2)}xx`)).toEqual(NONE);
  });

  it("does not open another link", async () => {
    const app = await buildApp();
    h.link.id = "33333333-3333-4333-8333-333333333333";
    const res = await app.inject({
      method: "POST",
      url: "/u/tok/unlock",
      payload: { password: "secret" },
    });
    h.link.id = LINK_ID;
    expect(await letsIn(app, res.cookies[0].value)).toEqual(NONE);
  });

  it("ends when the password changes", async () => {
    const app = await buildApp();
    const { value } = await unlock(app);
    h.link.passwordHash = "hash:other";
    expect(await letsIn(app, value)).toEqual(NONE);
  });

  it("ends after 24 hours, whatever the browser does", async () => {
    const app = await buildApp();
    const { res, value } = await unlock(app);
    expect(res.cookies[0].maxAge).toBe(24 * 60 * 60);
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: now + 24 * 60 * 60 * 1000 + 1000 });
    expect(await letsIn(app, value)).toEqual(NONE);
  });

  it("limits attempts to unlock", async () => {
    routes.length = 0;
    await buildApp();
    const route = routes.find((r) => r.url === "/u/:token/unlock");
    expect((route?.config as { rateLimit?: unknown })?.rateLimit).toEqual({
      max: 30,
      timeWindow: "1 minute",
    });
  });
});
