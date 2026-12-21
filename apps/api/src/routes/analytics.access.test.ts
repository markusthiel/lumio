import Fastify from "fastify";
import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * /analytics/* must follow the gallery access model (lib/gallery-access.ts):
 * a studio owner sees every gallery of the studio, everybody else only the
 * galleries they created or that were shared with them. Tenant-wide money
 * figures (print-shop orders and revenue) are for owner/admin only.
 *
 * Prisma is mocked. The raw SQL fake below honours a `= ANY(<ids>)`
 * restriction the way Postgres would, so the top lists show what the
 * caller would really get.
 */

const TENANT = "00000000-0000-0000-0000-0000000000aa";
const OWNER = "00000000-0000-0000-0000-000000000001";
const MEMBER = "00000000-0000-0000-0000-000000000002";
const ADMIN = "00000000-0000-0000-0000-000000000003";
const G_SHARED = "10000000-0000-0000-0000-000000000001"; // shared with MEMBER
const G_FOREIGN = "10000000-0000-0000-0000-000000000002"; // not shared

const role = vi.hoisted(() => ({ value: "owner" as "owner" | "admin" | "member", userId: "" }));

const m = vi.hoisted(() => ({
  galleryCount: vi.fn(),
  galleryFindMany: vi.fn(),
  galleryFindFirst: vi.fn(),
  fileCount: vi.fn(),
  eventCount: vi.fn(),
  selectionCount: vi.fn(),
  commentCount: vi.fn(),
  galleryAccessCount: vi.fn(),
  printOrderCount: vi.fn(),
  printOrderAggregate: vi.fn(),
  queryRaw: vi.fn(),
  queryRawUnsafe: vi.fn(),
}));

vi.mock("../services/feature-flags.js", () => ({
  isFeatureEnabled: async () => true,
}));

vi.mock("../db.js", () => ({
  prisma: {
    gallery: { count: m.galleryCount, findMany: m.galleryFindMany, findFirst: m.galleryFindFirst },
    file: { count: m.fileCount },
    event: { count: m.eventCount },
    selection: { count: m.selectionCount },
    comment: { count: m.commentCount },
    galleryAccess: { count: m.galleryAccessCount },
    printOrder: { count: m.printOrderCount, aggregate: m.printOrderAggregate },
    $queryRaw: m.queryRaw,
    $queryRawUnsafe: m.queryRawUnsafe,
  },
}));

import { registerAnalyticsRoutes } from "./analytics.js";

/** Galleries the given user may access, as the DB would resolve them. */
function accessibleFor(userId: string): string[] {
  if (userId === MEMBER) return [G_SHARED];
  if (userId === ADMIN) return [];
  return [G_SHARED, G_FOREIGN];
}

/** Turn whatever $queryRaw received into one Prisma.Sql. */
function toSql(args: unknown[]): Prisma.Sql {
  const [first, ...rest] = args;
  if (first && !Array.isArray(first) && typeof first === "object" && "values" in first) {
    return first as Prisma.Sql;
  }
  return Prisma.sql(first as TemplateStringsArray, ...(rest as never[]));
}

/** The id list bound to a `= ANY(...)` restriction, if any. */
function restrictedIds(sql: Prisma.Sql): string[] | null {
  if (!/=\s*ANY\s*\(/i.test(sql.sql)) return null;
  const arr = sql.values.find((v) => Array.isArray(v)) as string[] | undefined;
  return arr ?? null;
}

const TOP_ROWS = [
  { galleryId: G_FOREIGN, title: "Foreign wedding", slug: "foreign", visits: 9n, likes: 9n },
  { galleryId: G_SHARED, title: "Shared shoot", slug: "shared", visits: 1n, likes: 1n },
];

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", TENANT);
  app.decorateRequest("requireAuth", function () {
    return { user: { id: role.userId, tenantId: TENANT, role: role.value } };
  });
  await registerAnalyticsRoutes(app);
  await app.ready();
  return app;
}

function as(r: "owner" | "admin" | "member") {
  role.value = r;
  role.userId = r === "owner" ? OWNER : r === "admin" ? ADMIN : MEMBER;
}

beforeEach(() => {
  as("owner");
  for (const fn of Object.values(m)) fn.mockReset();
  m.galleryCount.mockResolvedValue(2);
  m.galleryFindMany.mockImplementation(async () =>
    accessibleFor(role.userId).map((id) => ({ id }))
  );
  m.galleryFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
    const restricted = "OR" in where;
    const ok = restricted
      ? accessibleFor(role.userId).includes(where.id as string)
      : [G_SHARED, G_FOREIGN].includes(where.id as string);
    return ok ? { id: where.id } : null;
  });
  for (const fn of [m.fileCount, m.eventCount, m.selectionCount, m.commentCount, m.galleryAccessCount, m.printOrderCount]) {
    fn.mockResolvedValue(3);
  }
  m.printOrderAggregate.mockResolvedValue({ _sum: { totalCents: 12345 } });
  const raw = async (...args: unknown[]) => {
    const sql = toSql(args);
    if (/AS\s+"galleryId"/.test(sql.sql)) {
      const ids = restrictedIds(sql);
      return TOP_ROWS.filter((r) => !ids || ids.includes(r.galleryId));
    }
    if (/visitors/.test(sql.sql)) return [{ visitors: 2n }];
    if (/engaged/.test(sql.sql)) return [{ engaged: 1n }];
    return [];
  };
  m.queryRaw.mockImplementation(raw);
  m.queryRawUnsafe.mockImplementation(async () => []);
});

/** Every Prisma where of the overview counts, by model. */
function countWheres() {
  return {
    gallery: m.galleryCount.mock.calls[0]?.[0]?.where,
    file: m.fileCount.mock.calls[0]?.[0]?.where,
    event: m.eventCount.mock.calls[0]?.[0]?.where,
    selection: m.selectionCount.mock.calls[0]?.[0]?.where,
    comment: m.commentCount.mock.calls[0]?.[0]?.where,
    galleryAccess: m.galleryAccessCount.mock.calls[0]?.[0]?.where,
  };
}

describe("GET /analytics/overview — member", () => {
  it("resolves the accessible galleries through the access model", async () => {
    as("member");
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/analytics/overview" });
    expect(res.statusCode).toBe(200);
    expect(m.galleryFindMany).toHaveBeenCalledTimes(1);
    const where = m.galleryFindMany.mock.calls[0][0].where;
    expect(where.tenantId).toBe(TENANT);
    expect(where.OR).toEqual([
      { ownerId: MEMBER },
      { collaborators: { some: { userId: MEMBER } } },
    ]);
    await app.close();
  });

  it("restricts every count to the accessible galleries", async () => {
    as("member");
    const app = await buildApp();
    await app.inject({ method: "GET", url: "/analytics/overview" });
    const w = countWheres();
    expect(w.gallery).toMatchObject({ tenantId: TENANT, id: { in: [G_SHARED] } });
    expect(w.file).toMatchObject({ gallery: { tenantId: TENANT, id: { in: [G_SHARED] } } });
    expect(w.event).toMatchObject({ tenantId: TENANT, targetId: { in: [G_SHARED] } });
    expect(w.selection).toMatchObject({ file: { gallery: { tenantId: TENANT, id: { in: [G_SHARED] } } } });
    expect(w.comment).toMatchObject({ file: { gallery: { tenantId: TENANT, id: { in: [G_SHARED] } } } });
    expect(w.galleryAccess).toMatchObject({ gallery: { tenantId: TENANT, id: { in: [G_SHARED] } } });
    await app.close();
  });

  it("restricts every raw SQL statement and keeps it parameterised", async () => {
    as("member");
    const app = await buildApp();
    await app.inject({ method: "GET", url: "/analytics/overview" });
    expect(m.queryRawUnsafe).not.toHaveBeenCalled();
    // daily visits, daily likes, top by visits, top by likes, storage trend
    expect(m.queryRaw).toHaveBeenCalledTimes(5);
    for (const call of m.queryRaw.mock.calls) {
      const sql = toSql(call);
      expect(restrictedIds(sql), sql.sql).toEqual([G_SHARED]);
      expect(sql.sql).not.toContain(G_SHARED);
    }
    await app.close();
  });

  it("lists only the accessible gallery in both top lists", async () => {
    as("member");
    const app = await buildApp();
    const body = (await app.inject({ method: "GET", url: "/analytics/overview" })).json();
    expect(body.top.byVisits.map((r: { galleryId: string }) => r.galleryId)).toEqual([G_SHARED]);
    expect(body.top.byLikes.map((r: { galleryId: string }) => r.galleryId)).toEqual([G_SHARED]);
    expect(JSON.stringify(body)).not.toContain("Foreign wedding");
    await app.close();
  });

  it("hides print-shop orders and revenue but keeps the response shape", async () => {
    as("member");
    const app = await buildApp();
    const body = (await app.inject({ method: "GET", url: "/analytics/overview" })).json();
    expect(m.printOrderCount).not.toHaveBeenCalled();
    expect(m.printOrderAggregate).not.toHaveBeenCalled();
    expect(body.totals.printOrders).toBe(0);
    expect(body.totals.printRevenueCents).toBe(0);
    await app.close();
  });

  it("a member without any gallery sees nothing (no unrestricted fallback)", async () => {
    as("member");
    m.galleryFindMany.mockResolvedValue([]);
    const app = await buildApp();
    const body = (await app.inject({ method: "GET", url: "/analytics/overview" })).json();
    expect(countWheres().gallery).toMatchObject({ id: { in: [] } });
    for (const call of m.queryRaw.mock.calls) {
      expect(restrictedIds(toSql(call))).toEqual([]);
    }
    expect(body.top.byVisits).toEqual([]);
    await app.close();
  });
});

describe("GET /analytics/overview — admin", () => {
  it("follows the access model for galleries but sees print-shop revenue", async () => {
    as("admin");
    const app = await buildApp();
    const body = (await app.inject({ method: "GET", url: "/analytics/overview" })).json();
    expect(m.galleryFindMany).toHaveBeenCalledTimes(1);
    expect(countWheres().gallery).toMatchObject({ id: { in: [] } });
    expect(m.printOrderCount.mock.calls[0][0].where.tenantId).toBe(TENANT);
    expect(body.totals.printRevenueCents).toBe(12345);
    await app.close();
  });
});

describe("GET /analytics/overview — owner", () => {
  it("sees every gallery of the studio, unrestricted, plus revenue", async () => {
    as("owner");
    const app = await buildApp();
    const body = (await app.inject({ method: "GET", url: "/analytics/overview" })).json();
    expect(m.galleryFindMany).not.toHaveBeenCalled();
    const w = countWheres();
    expect(w.gallery).toEqual({ tenantId: TENANT });
    expect(w.event).not.toHaveProperty("targetId");
    for (const call of m.queryRaw.mock.calls) {
      expect(restrictedIds(toSql(call))).toBeNull();
    }
    expect(body.top.byVisits.map((r: { galleryId: string }) => r.galleryId)).toEqual([
      G_FOREIGN,
      G_SHARED,
    ]);
    expect(body.totals.printOrders).toBe(3);
    expect(body.totals.printRevenueCents).toBe(12345);
    await app.close();
  });
});

describe("GET /analytics/galleries/:id/funnel", () => {
  it("returns 404 to a member for a gallery not shared with them", async () => {
    as("member");
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: `/analytics/galleries/${G_FOREIGN}/funnel` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "not_found" });
    expect(m.queryRaw).not.toHaveBeenCalled();
    await app.close();
  });

  it("serves the funnel of a gallery shared with the member", async () => {
    as("member");
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: `/analytics/galleries/${G_SHARED}/funnel` });
    expect(res.statusCode).toBe(200);
    expect(res.json().steps[0]).toMatchObject({ key: "visitors", count: 2 });
    await app.close();
  });

  it("lets the owner open any gallery of the studio", async () => {
    as("owner");
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: `/analytics/galleries/${G_FOREIGN}/funnel` });
    expect(res.statusCode).toBe(200);
    expect(m.galleryFindFirst.mock.calls[0][0].where).toEqual({ id: G_FOREIGN, tenantId: TENANT });
    await app.close();
  });
});
