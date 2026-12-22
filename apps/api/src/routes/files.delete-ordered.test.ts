import Fastify from "fastify";
import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Deleting photos (studio single, studio bulk, Lightroom plug-in): a photo
 * in a print order is refused before anything is touched, and storage is
 * only cleaned once the rows are gone.
 */

const GALLERY = "00000000-0000-4000-8000-0000000000a1";
const F1 = "00000000-0000-4000-8000-000000000001";
const F2 = "00000000-0000-4000-8000-000000000002";

const h = vi.hoisted(() => ({
  calls: [] as string[],
  rows: new Set<string>(),
  /** Files with a print order item. */
  ordered: new Set<string>(),
  /** Ordered between the check and the delete. */
  orderedDuringDelete: null as string | null,
  /** SQL and ids of the row lock. */
  lock: null as { sql: string; ids: string[]; inTransaction: boolean } | null,
  inTransaction: false,
  /** Another reason for a foreign key failure, no print order involved. */
  otherForeignKey: false,
  storageErrorFor: null as string | null,
  warn: vi.fn(),
  zip: vi.fn(async () => 0),
  audit: vi.fn(async () => {}),
  publish: vi.fn(),
}));

function row(id: string) {
  return {
    id,
    galleryId: GALLERY,
    originalFilename: `${id.slice(-1)}.jpg`,
    storageKey: `orig/${id}`,
    renditions: [{ storageKey: `thumb/${id}` }],
    gallery: { tenantId: "t1", ownerId: "u1", collaborators: [] },
  };
}

vi.mock("../db.js", () => {
  const deleteRows = (ids: string[]) => {
    if (h.orderedDuringDelete) h.ordered.add(h.orderedDuringDelete);
    if (h.otherForeignKey || ids.some((id) => h.ordered.has(id))) {
      throw new Prisma.PrismaClientKnownRequestError("Foreign key constraint violated", {
        code: "P2003",
        clientVersion: "test",
        meta: { field_name: "print_order_items_fileId_fkey (index)" },
      });
    }
    h.calls.push("rows deleted");
    const hit = ids.filter((id) => h.rows.delete(id));
    return { count: hit.length };
  };
  const prisma = {
    $queryRaw: async (sql: TemplateStringsArray, ids: string[]) => {
      h.lock = { sql: sql.join("?"), ids, inTransaction: h.inTransaction };
      return [];
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      h.inTransaction = true;
      try {
        return await fn(prisma);
      } finally {
        h.inTransaction = false;
      }
    },
    gallery: { findFirst: async () => ({ id: GALLERY }) },
    file: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        h.rows.has(where.id) ? row(where.id) : null,
      findMany: async ({
        where,
      }: {
        where: { id: { in: string[] }; printOrderItems?: unknown };
      }) =>
        where.id.in
          .filter((id) => h.rows.has(id) && (!where.printOrderItems || h.ordered.has(id)))
          .map(row),
      delete: async ({ where }: { where: { id: string } }) => deleteRows([where.id]),
      deleteMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        deleteRows(where.id.in),
    },
  };
  return { prisma };
});
vi.mock("../services/storage.js", async (orig) => ({
  ...(await orig<typeof import("../services/storage.js")>()),
  deleteObject: async (key: string) => {
    h.calls.push(`storage ${key}`);
    if (key === h.storageErrorFor) throw new Error("storage down");
  },
}));
vi.mock("../logger.js", () => ({ logger: { warn: h.warn, info: vi.fn(), error: vi.fn() } }));
vi.mock("../services/zip-cache.js", () => ({
  galleriesShowingFiles: async (id: string) => [id],
  invalidateZipCacheForGallery: h.zip,
}));
vi.mock("../services/audit.js", () => ({ logEvent: h.audit }));
vi.mock("../services/events.js", () => ({ publish: h.publish }));
vi.mock("../services/queue.js", () => ({ enqueue: vi.fn(), Queues: {} }));
vi.mock("../lib/gallery-access.js", () => ({
  galleryAccessWhere: () => ({}),
  canAccessGallery: () => true,
}));

import { registerFileRoutes } from "./files.js";
import { registerPluginRoutes } from "./plugin.js";

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1" } } as never;
  });
  await registerFileRoutes(app);
  await registerPluginRoutes(app);
  await app.ready();
  return app;
}

type Call = { method: "DELETE" | "POST"; url: string; payload?: object };
const PATHS: Array<[string, (ids: string[]) => Call, string]> = [
  ["DELETE /files/:id", ([id]) => ({ method: "DELETE", url: `/files/${id}` }), "file.delete"],
  [
    "POST /files/bulk-action",
    (ids) => ({
      method: "POST",
      url: "/files/bulk-action",
      payload: { galleryId: GALLERY, fileIds: ids, action: "delete" },
    }),
    "file.bulk",
  ],
  [
    "DELETE /plugin/galleries/:id/files/:fileId",
    ([id]) => ({ method: "DELETE", url: `/plugin/galleries/${GALLERY}/files/${id}` }),
    "file.deleted",
  ],
];

beforeEach(() => {
  h.calls = [];
  h.rows = new Set([F1, F2]);
  h.ordered = new Set();
  h.orderedDuringDelete = null;
  h.otherForeignKey = false;
  h.lock = null;
  h.storageErrorFor = null;
  vi.clearAllMocks();
});

describe.each(PATHS)("%s", (_name, call, action) => {
  it("deletes the row first, then original and renditions", async () => {
    const res = await (await buildApp()).inject(call([F1]));
    expect(res.statusCode).toBeLessThan(300);
    expect(h.calls).toEqual(["rows deleted", `storage orig/${F1}`, `storage thumb/${F1}`]);
    expect(h.zip).toHaveBeenCalledTimes(1);
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action }));
  });

  it("locks the rows in id order before it looks for print orders", async () => {
    await (await buildApp()).inject(call([F1]));
    expect(h.lock?.sql).toMatch(/ORDER BY "id"\s+FOR UPDATE/);
    expect(h.lock).toMatchObject({ ids: [F1], inTransaction: true });
  });

  it("refuses an ordered photo and touches nothing", async () => {
    h.ordered.add(F1);
    const res = await (await buildApp()).inject(call([F1]));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      error: "file_has_print_orders",
      files: [{ id: F1, filename: "1.jpg" }],
    });
    expect(res.json().message).toContain("1.jpg");
    expect(h.calls).toEqual([]);
    expect(h.zip).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("answers 409 and keeps storage when the photo is ordered during the delete", async () => {
    h.orderedDuringDelete = F1;
    const res = await (await buildApp()).inject(call([F1]));
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("file_has_print_orders");
    expect(h.calls).toEqual([]);
  });

  it("does not report an unrelated foreign key failure as a print order", async () => {
    h.otherForeignKey = true;
    const res = await (await buildApp()).inject(call([F1]));
    expect(res.statusCode).toBe(500);
    expect(h.calls).toEqual([]);
  });

  it("logs the keys that could not be removed and still cleans the rest", async () => {
    h.storageErrorFor = `orig/${F1}`;
    const res = await (await buildApp()).inject(call([F1]));
    expect(res.statusCode).toBeLessThan(300);
    expect(h.calls).toContain(`storage thumb/${F1}`);
    expect(h.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        galleryId: GALLERY,
        fileId: F1,
        storageKeys: [`orig/${F1}`],
      }),
      "files.storage_orphaned"
    );
  });
});

describe("bulk delete with one ordered photo in the selection", () => {
  it("refuses the whole call and names only the ordered photo", async () => {
    h.ordered.add(F2);
    const res = await (await buildApp()).inject(PATHS[1][1]([F1, F2]));
    expect(res.statusCode).toBe(409);
    expect(res.json().files).toEqual([{ id: F2, filename: "2.jpg" }]);
    expect(h.rows).toEqual(new Set([F1, F2]));
    expect(h.calls).toEqual([]);
    expect(h.publish).not.toHaveBeenCalled();
  });
});
