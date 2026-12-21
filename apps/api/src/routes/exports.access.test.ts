import Fastify, { type FastifyRequest } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Access rules for the studio export routes:
 *   - single-gallery export respects galleryAccessWhere()
 *   - exporting the whole tenant is owner-only
 *   - non-owners only see/download/delete exports they triggered themselves
 */

const galleryFindFirst = vi.hoisted(() => vi.fn());
const exportFindMany = vi.hoisted(() => vi.fn());
const exportFindFirst = vi.hoisted(() => vi.fn());
const exportDelete = vi.hoisted(() => vi.fn());
const createExport = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    gallery: { findFirst: galleryFindFirst },
    tenantExport: {
      findMany: exportFindMany,
      findFirst: exportFindFirst,
      delete: exportDelete,
    },
  },
}));
vi.mock("../services/export-service.js", () => ({ createExport }));
vi.mock("../services/storage.js", () => ({
  presignGet: vi.fn().mockResolvedValue("https://s3.example/signed"),
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));

import { registerTenantExportRoutes } from "./exports.js";

const OWNER = "u-owner";
const MEMBER = "u-member";
const G = "gggggggg-gggg-4ggg-8ggg-gggggggggggg";
const E = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

async function buildApp(role: "owner" | "admin" | "member", userId: string) {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: userId, tenantId: "t1", role } };
  });
  // Not an impersonation session: behaves like requireAuth.
  app.decorateRequest("requireNotImpersonated", function (this: FastifyRequest) {
    return this.requireAuth();
  });
  await registerTenantExportRoutes(app);
  await app.ready();
  return app;
}

beforeEach(() => {
  galleryFindFirst.mockReset();
  exportFindMany.mockReset().mockResolvedValue([]);
  exportFindFirst.mockReset();
  exportDelete.mockReset().mockResolvedValue({});
  createExport.mockReset().mockResolvedValue({ exportId: E, itemCount: 1, token: null });
});

describe("POST /exports/galleries/:galleryId", () => {
  it("member without access to the gallery gets 404 and no export", async () => {
    galleryFindFirst.mockResolvedValue(null);
    const app = await buildApp("member", MEMBER);
    const res = await app.inject({ method: "POST", url: `/exports/galleries/${G}` });
    expect(res.statusCode).toBe(404);
    expect(createExport).not.toHaveBeenCalled();
    const where = galleryFindFirst.mock.calls[0][0].where;
    expect(where).toMatchObject({ id: G, tenantId: "t1" });
    expect(where.OR).toEqual([
      { ownerId: MEMBER },
      { collaborators: { some: { userId: MEMBER } } },
    ]);
  });

  it("owner lookup is scoped by tenant only", async () => {
    galleryFindFirst.mockResolvedValue({ id: G, title: "x" });
    const app = await buildApp("owner", OWNER);
    const res = await app.inject({ method: "POST", url: `/exports/galleries/${G}` });
    expect(res.statusCode).toBe(201);
    expect(galleryFindFirst.mock.calls[0][0].where).toEqual({ id: G, tenantId: "t1" });
  });
});

describe("POST /exports/tenant", () => {
  it.each(["member", "admin"] as const)("%s gets 403 and no export is created", async (role) => {
    const app = await buildApp(role, MEMBER);
    const res = await app.inject({ method: "POST", url: "/exports/tenant" });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("forbidden");
    expect(createExport).not.toHaveBeenCalled();
  });

  it("owner can still export the whole tenant", async () => {
    const app = await buildApp("owner", OWNER);
    const res = await app.inject({ method: "POST", url: "/exports/tenant" });
    expect(res.statusCode).toBe(201);
    expect(createExport).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "t1", galleryIds: null, triggeredByUserId: OWNER })
    );
  });
});

describe("GET /exports", () => {
  it("member only lists exports they triggered", async () => {
    const app = await buildApp("member", MEMBER);
    const res = await app.inject({ method: "GET", url: "/exports" });
    expect(res.statusCode).toBe(200);
    expect(exportFindMany.mock.calls[0][0].where).toEqual({
      tenantId: "t1",
      triggeredByUserId: MEMBER,
    });
  });

  it("owner lists all exports of the tenant", async () => {
    const app = await buildApp("owner", OWNER);
    await app.inject({ method: "GET", url: "/exports" });
    expect(exportFindMany.mock.calls[0][0].where).toEqual({ tenantId: "t1" });
  });
});

describe("GET /exports/:id", () => {
  it("member cannot read an export triggered by someone else", async () => {
    exportFindFirst.mockResolvedValue(null);
    const app = await buildApp("member", MEMBER);
    const res = await app.inject({ method: "GET", url: `/exports/${E}` });
    expect(res.statusCode).toBe(404);
    expect(exportFindFirst.mock.calls[0][0].where).toEqual({
      id: E,
      tenantId: "t1",
      triggeredByUserId: MEMBER,
    });
  });

  it("owner reads any export of the tenant", async () => {
    exportFindFirst.mockResolvedValue({
      id: E, source: "studio", status: "ready", expiresAt: new Date(), createdAt: new Date(), items: [],
    });
    const app = await buildApp("owner", OWNER);
    const res = await app.inject({ method: "GET", url: `/exports/${E}` });
    expect(res.statusCode).toBe(200);
    expect(exportFindFirst.mock.calls[0][0].where).toEqual({ id: E, tenantId: "t1" });
  });
});

describe("DELETE /exports/:id", () => {
  it("member cannot delete an export triggered by someone else", async () => {
    exportFindFirst.mockResolvedValue(null);
    const app = await buildApp("member", MEMBER);
    const res = await app.inject({ method: "DELETE", url: `/exports/${E}` });
    expect(res.statusCode).toBe(404);
    expect(exportDelete).not.toHaveBeenCalled();
    expect(exportFindFirst.mock.calls[0][0].where).toEqual({
      id: E,
      tenantId: "t1",
      triggeredByUserId: MEMBER,
    });
  });

  it("owner can delete any export of the tenant", async () => {
    exportFindFirst.mockResolvedValue({ id: E });
    const app = await buildApp("owner", OWNER);
    const res = await app.inject({ method: "DELETE", url: `/exports/${E}` });
    expect(res.statusCode).toBe(204);
    expect(exportFindFirst.mock.calls[0][0].where).toEqual({ id: E, tenantId: "t1" });
    expect(exportDelete).toHaveBeenCalled();
  });
});
