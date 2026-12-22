import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GET /search only returns galleries (and files of galleries) the caller may
 * access: the text search narrows the access filter, it never replaces it.
 * Members and admins reach the galleries they own or that are shared with
 * them, the studio owner reaches every gallery of the studio.
 *
 * The where clause is evaluated against rows, so the test does not depend on
 * how the two conditions are combined.
 */

type Row = Record<string, unknown>;

const db = vi.hoisted(() => ({
  galleries: [] as Record<string, unknown>[],
  files: [] as Record<string, unknown>[],
}));

/** Minimal where evaluator; throws on anything it does not know. */
const matches = vi.hoisted(() => {
  const match = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([key, cond]) => {
      if (key === "AND") return (cond as Row[]).every((c) => match(row, c));
      if (key === "OR") return (cond as Row[]).some((c) => match(row, c));
      const value = row[key];
      if (cond === null || typeof cond !== "object") return value === cond;
      const c = cond as Row;
      if ("contains" in c) {
        return String(value ?? "").toLowerCase().includes(String(c.contains).toLowerCase());
      }
      if ("some" in c) return (value as Row[]).some((v) => match(v, c.some as Row));
      if (value !== null && typeof value === "object") return match(value as Row, c);
      throw new Error(`unsupported condition on ${key}`);
    });
  return match;
});

vi.mock("../db.js", () => ({
  prisma: {
    gallery: {
      findMany: async ({ where }: { where: Row }) => db.galleries.filter((g) => matches(g, where)),
    },
    file: {
      findMany: async ({ where }: { where: Row }) => db.files.filter((f) => matches(f, where)),
    },
    branding: { findMany: async () => [] },
    galleryTemplate: { findMany: async () => [] },
  },
}));

import { registerSearchRoutes } from "./search.js";

const ME = "u-me";

function gallery(id: string, over: Row = {}): Row {
  return {
    id,
    tenantId: "t1",
    ownerId: "u-other",
    collaborators: [],
    slug: `slug-${id}`,
    title: `Wedding ${id}`,
    description: null,
    status: "live",
    ...over,
  };
}

async function search(role: string) {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: ME, tenantId: "t1", role } };
  });
  await registerSearchRoutes(app);
  const res = await app.inject({ method: "GET", url: "/search?q=wedding&limit=20" });
  await app.close();
  expect(res.statusCode).toBe(200);
  const body = res.json() as { galleries: { id: string }[]; files: { galleryId: string }[] };
  return {
    galleries: body.galleries.map((g) => g.id),
    files: body.files.map((f) => f.galleryId),
  };
}

beforeEach(() => {
  db.galleries = [
    gallery("own", { ownerId: ME }),
    gallery("shared", { collaborators: [{ userId: ME }] }),
    gallery("foreign"),
    gallery("other-title", { ownerId: ME, title: "Portraits" }),
    gallery("other-tenant", { tenantId: "t2", ownerId: ME }),
  ];
  db.files = db.galleries.map((g) => ({
    id: `f-${g.id}`,
    galleryId: g.id,
    originalFilename: "wedding.jpg",
    kind: "image",
    status: "ready",
    gallery: g,
  }));
});

describe("GET /search access", () => {
  it.each(["member", "admin"])("%s finds only own and shared galleries", async (role) => {
    const res = await search(role);
    expect(res.galleries).toEqual(["own", "shared"]);
    expect(res.files).toEqual(["own", "shared", "other-title"]);
  });

  it("owner finds every matching gallery of the studio", async () => {
    const res = await search("owner");
    expect(res.galleries).toEqual(["own", "shared", "foreign"]);
    expect(res.files).toEqual(["own", "shared", "foreign", "other-title"]);
  });
});
