import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Header images, logos and slideshow music of galleries and landing pages:
 * the size has to be declared (it is part of the signed upload address), the
 * plan's storage must have room for it, and a key can only be stored once the
 * object behind it exists and keeps the limit.
 */
const h = vi.hoisted(() => ({
  config: {
    DEPLOYMENT_MODE: "single",
    PUBLIC_URL: "http://localhost:3000",
    BILLING_ENABLED: false,
  },
  row: {} as Record<string, unknown>,
  update: vi.fn(),
  presignPut: vi.fn(),
  headObject: vi.fn(),
  deleteObject: vi.fn(),
  checkStorageLimit: vi.fn(),
  listStoredVersions: vi.fn(),
  issue: vi.fn(),
}));

vi.mock("../config.js", () => ({ config: h.config }));
vi.mock("../db.js", () => {
  const model = {
    findFirst: async () => h.row,
    findMany: async () => [h.row],
    update: h.update,
  };
  return {
    prisma: {
      gallery: model,
      landingPage: model,
      tenant: { findUnique: async () => ({}) },
      $transaction: async (arg: unknown) =>
        typeof arg === "function"
          ? arg({ landingPage: model, gallery: model })
          : Promise.all(arg as Promise<unknown>[]),
    },
  };
});
vi.mock("../services/storage.js", () => ({
  presignPut: h.presignPut,
  presignGet: async () => "https://s3.example/get",
  headObject: h.headObject,
  deleteObject: h.deleteObject,
  getObjectStream: vi.fn(),
  listStoredVersions: h.listStoredVersions,
}));
vi.mock("../services/usage.js", async (orig) => ({
  ...(await orig<typeof import("../services/usage.js")>()),
  checkStorageLimit: h.checkStorageLimit,
}));
vi.mock("../services/feature-flags.js", () => ({ isFeatureEnabled: async () => true }));
vi.mock("../logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../services/queue.js", () => ({
  enqueue: vi.fn(),
  Queues: {},
  queueRedis: () => ({ eval: h.issue }),
}));
vi.mock("../services/audit.js", () => ({ logEvent: async () => {} }));
vi.mock("../services/webhooks.js", () => ({ publishEvent: vi.fn() }));

import { registerGalleryRoutes } from "./galleries.js";
import { registerLandingPageRoutes } from "./landing-pages.js";

const ID = "11111111-2222-4333-8444-555555555555";
const MB = 1024 * 1024;

async function call(method: "POST" | "PATCH", url: string, payload: object) {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: "t1", role: "owner" } };
  });
  await registerGalleryRoutes(app);
  await registerLandingPageRoutes(app);
  const res = await app.inject({ method, url, payload });
  await app.close();
  return res;
}

const TARGETS = [
  { name: "gallery", base: `/galleries/${ID}`, prefix: `t/t1/galleries/${ID}/assets/` },
  { name: "landing page", base: `/pages/${ID}`, prefix: "" },
];

describe.each(TARGETS)("$name", ({ base, prefix }) => {
  beforeEach(async () => {
    h.config.BILLING_ENABLED = false;
    h.row = {
      id: ID,
      tenantId: "t1",
      slug: "s",
      title: "T",
      status: "draft",
      access: "public",
      passwordHash: null,
      heroUrl: null,
      eventLogoUrl: null,
      slideshowAudioUrl: null,
      heroFileId: null,
      brandingId: null,
      isStudioDefault: false,
      watermarkEnabled: false,
      downloadEnabled: true,
      downloadOriginalsEnabled: true,
      downloadWebEnabled: true,
    };
    h.update.mockReset().mockResolvedValue(h.row);
    h.presignPut.mockReset().mockResolvedValue("https://s3.example/put");
    h.headObject.mockReset().mockResolvedValue({ sizeBytes: BigInt(10 * MB) });
    h.deleteObject.mockReset().mockResolvedValue(undefined);
    h.checkStorageLimit.mockReset().mockResolvedValue({ ok: true });
    h.issue.mockReset().mockResolvedValue(1);
    h.listStoredVersions.mockReset().mockImplementation(async function* () {});
    if (!prefix) {
      const { pageAssetPrefix } = await import("../services/landing-page-design.js");
      prefix = pageAssetPrefix("t1", ID);
    }
  });

  const presign = (extra: object) =>
    call("POST", `${base}/assets/presign`, { kind: "hero", contentType: "image/jpeg", ...extra });

  it("hands out no upload address without a declared size", async () => {
    const res = await presign({});
    expect(res.statusCode).not.toBe(200);
    expect(h.presignPut).not.toHaveBeenCalled();
  });

  it("signs the declared size, up to 10 MB", async () => {
    expect((await presign({ contentLength: 10 * MB + 1 })).json().error).toBe("asset_too_large");
    expect(h.presignPut).not.toHaveBeenCalled();
    expect((await presign({ contentLength: 10 * MB })).statusCode).toBe(200);
    expect(h.presignPut.mock.calls[0][0].contentLength).toBe(10 * MB);
  });

  it("asks for room in the plan's storage", async () => {
    h.config.BILLING_ENABLED = true;
    h.checkStorageLimit.mockResolvedValue({ ok: false, error: "storage_limit_exceeded" });
    const res = await presign({ contentLength: 1000 });
    expect(res.statusCode).toBe(402);
    expect(h.checkStorageLimit).toHaveBeenCalledWith("t1", 1000n);
    expect(h.presignPut).not.toHaveBeenCalled();
  });

  it("cleans up in its own folder, and refuses when too much was uploaded", async () => {
    const key = `${prefix}old.jpg`;
    h.listStoredVersions.mockImplementation(async function* () {
      yield [{ key, lastModified: new Date(0), sizeBytes: 1, superseded: false }];
    });
    expect((await presign({ contentLength: 1000 })).statusCode).toBe(200);
    expect(h.listStoredVersions).toHaveBeenCalledWith(prefix);
    expect(h.deleteObject).toHaveBeenCalledWith(key, undefined);
    expect(h.presignPut.mock.calls[0][0].key.startsWith(prefix)).toBe(true);
    h.presignPut.mockClear();
    h.issue.mockResolvedValue(0);
    const res = await presign({ contentLength: 1000 });
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toBe("asset_upload_limit");
    expect(h.presignPut).not.toHaveBeenCalled();
  });

  it.each(["heroUrl", "eventLogoUrl"])("refuses a %s whose object is missing", async (field) => {
    h.headObject.mockResolvedValue(null);
    const res = await call("PATCH", base, { [field]: `${prefix}x-1.jpg` });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("asset_not_uploaded");
    expect(h.update).not.toHaveBeenCalled();
  });

  it("refuses and deletes an object above the limit", async () => {
    h.headObject.mockResolvedValue({ sizeBytes: BigInt(10 * MB + 1) });
    const res = await call("PATCH", base, { heroUrl: `${prefix}hero-1.jpg` });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("asset_too_large");
    expect(h.deleteObject).toHaveBeenCalledWith(`${prefix}hero-1.jpg`);
    expect(h.update).not.toHaveBeenCalled();
  });

  it("accepts an object within the limit", async () => {
    await call("PATCH", base, { heroUrl: `${prefix}hero-1.jpg` });
    expect(h.headObject).toHaveBeenCalledWith(`${prefix}hero-1.jpg`);
    expect(h.update).toHaveBeenCalled();
  });

  it("leaves assets alone that are already in use", async () => {
    h.row.heroUrl = `${prefix}hero-1.jpg`;
    h.headObject.mockResolvedValue({ sizeBytes: BigInt(50 * MB) });
    await call("PATCH", base, { heroUrl: `${prefix}hero-1.jpg` });
    expect(h.update).toHaveBeenCalled();
    // Used as header image: refused as a logo, but not deleted.
    const res = await call("PATCH", base, { eventLogoUrl: `${prefix}hero-1.jpg` });
    expect(res.json().error).toBe("asset_too_large");
    expect(h.deleteObject).not.toHaveBeenCalled();
  });
});

describe("slideshow music", () => {
  const key = `t/t1/galleries/${ID}/assets/audio-1.mp3`;
  it("may have up to 30 MB", async () => {
    h.row.slideshowAudioUrl = null;
    h.update.mockReset().mockResolvedValue(h.row);
    h.headObject.mockResolvedValue({ sizeBytes: BigInt(30 * MB) });
    await call("PATCH", `/galleries/${ID}`, { slideshowAudioUrl: key });
    expect(h.update).toHaveBeenCalled();
    h.headObject.mockResolvedValue({ sizeBytes: BigInt(30 * MB + 1) });
    const res = await call("PATCH", `/galleries/${ID}`, { slideshowAudioUrl: key });
    expect(res.json().error).toBe("asset_too_large");
    const tooBig = await call("POST", `/galleries/${ID}/assets/presign`, {
      kind: "audio",
      contentType: "audio/mpeg",
      contentLength: 30 * MB + 1,
    });
    expect(tooBig.json().error).toBe("asset_too_large");
  });
});
