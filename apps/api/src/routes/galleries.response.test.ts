import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What the studio gallery routes return:
 *  - never the password hash, only whether a password is set (hasPassword);
 *  - collection galleries that use files of a gallery by title only when the
 *    caller may open them, otherwise just how many there are.
 */

const galleryFindFirst = vi.hoisted(() => vi.fn());
const galleryFindMany = vi.hoisted(() => vi.fn());
const galleryCreate = vi.hoisted(() => vi.fn());
const galleryUpdate = vi.hoisted(() => vi.fn());

vi.mock("../config.js", () => ({
  config: {
    DEPLOYMENT_MODE: "single",
    PUBLIC_URL: "http://localhost:3000",
    BILLING_ENABLED: false,
    LOG_LEVEL: "silent",
  },
}));
vi.mock("../db.js", () => ({
  prisma: {
    gallery: {
      findFirst: galleryFindFirst,
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: galleryFindMany,
      create: galleryCreate,
      update: galleryUpdate,
    },
  },
}));
vi.mock("../services/gallery-lookup.js", () => ({ resolveGalleryBySlug: vi.fn() }));
vi.mock("../services/storage.js", () => ({
  presignGet: vi.fn(),
  presignPut: vi.fn(),
  getObjectStream: vi.fn(),
}));
vi.mock("../services/tenant.js", () => ({ isTenantPubliclyVisible: () => true }));
vi.mock("../services/queue.js", () => ({ enqueue: vi.fn(), Queues: {} }));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/webhooks.js", () => ({ publishEvent: vi.fn() }));

import { registerGalleryRoutes } from "./galleries.js";

const G = "11111111-2222-4333-8444-555555555555";
const ME = "u-me";
const HASH = "$argon2id$v=19$stored";

const ROW = {
  id: G,
  tenantId: "t1",
  ownerId: ME,
  slug: "wedding",
  title: "Wedding",
  kind: "standard",
  mode: "collaboration",
  status: "draft",
  watermarkEnabled: false,
  downloadEnabled: true,
  downloadOriginalsEnabled: true,
  downloadWebEnabled: true,
  passwordHash: null as string | null,
};

async function request(
  role: string,
  method: "GET" | "POST" | "PATCH",
  url: string,
  payload?: Record<string, unknown>
) {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: ME, tenantId: "t1", role } };
  });
  await registerGalleryRoutes(app);
  const res = await app.inject({ method, url, payload });
  await app.close();
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  galleryFindFirst.mockResolvedValue({ ...ROW, files: [], tags: [], _count: { files: 0 } });
  galleryFindMany.mockResolvedValue([]);
  galleryCreate.mockResolvedValue(ROW);
  galleryUpdate.mockResolvedValue({ ...ROW, passwordHash: HASH });
});

describe("password hash", () => {
  it("PATCH returns hasPassword instead of the hash", async () => {
    const res = await request("owner", "PATCH", `/galleries/${G}`, { title: "New" });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain("passwordHash");
    expect(res.body).not.toContain("argon2");
    expect(res.json().gallery).toMatchObject({ id: G, slug: "wedding", hasPassword: true });
  });

  it("PATCH says so when no password is set", async () => {
    galleryUpdate.mockResolvedValue(ROW);
    const res = await request("owner", "PATCH", `/galleries/${G}`, { password: null });
    expect(res.json().gallery.hasPassword).toBe(false);
  });

  it("POST returns hasPassword instead of the hash", async () => {
    const res = await request("owner", "POST", "/galleries", { title: "Wedding" });
    expect(res.statusCode).toBe(201);
    expect(res.body).not.toContain("passwordHash");
    expect(res.json().gallery).toMatchObject({ id: G, hasPassword: false });
  });
});

describe("GET /galleries/:id usedInCollections", () => {
  beforeEach(() => {
    galleryFindMany.mockResolvedValue([
      { id: "c1", title: "Mine", ownerId: ME, collaborators: [] },
      { id: "c2", title: "Secret project", ownerId: "u-other", collaborators: [] },
      { id: "c3", title: "Shared", ownerId: "u-other", collaborators: [{ userId: ME }] },
    ]);
  });

  it.each(["member", "admin"])("names only collections the %s can open", async (role) => {
    const res = await request(role, "GET", `/galleries/${G}`);
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain("Secret project");
    expect(res.body).not.toContain("c2");
    expect(res.json().gallery.usedInCollections).toEqual([
      { id: "c1", title: "Mine" },
      { id: "c3", title: "Shared" },
    ]);
    expect(res.json().gallery.usedInCollectionsHidden).toBe(1);
  });

  it("names all of them for the owner", async () => {
    const res = await request("owner", "GET", `/galleries/${G}`);
    expect(res.json().gallery.usedInCollections).toHaveLength(3);
    expect(res.json().gallery.usedInCollectionsHidden).toBe(0);
  });
});
