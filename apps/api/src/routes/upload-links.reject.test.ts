import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Rejecting an upload removes its original for good. So it only works for
 * uploads that still wait for approval, never for a photo in a print order,
 * and storage is touched only after the row says "rejected". A rejected
 * upload cannot be approved afterwards: there is no original left to show.
 */

const GALLERY = "00000000-0000-4000-8000-0000000000a1";
const PENDING = "00000000-0000-4000-8000-000000000001";
const VISIBLE = "00000000-0000-4000-8000-000000000002";
const REJECTED = "00000000-0000-4000-8000-000000000003";
const ORDERED = "00000000-0000-4000-8000-000000000004";

const h = vi.hoisted(() => ({
  calls: [] as string[],
  visibility: {} as Record<string, string>,
  ordered: new Set<string>(),
  /** Runs right before the row is locked: what a parallel request did. */
  beforeLock: null as (() => void) | null,
  storageDown: false,
  warn: vi.fn(),
  audit: vi.fn(async () => {}),
  publish: vi.fn(),
}));

const fakePrisma = vi.hoisted(() => {
  type Where = {
    id: string | { in: string[] };
    publicVisibility?: string | { not: string };
    printOrderItems?: unknown;
  };
  const matching = (where: Where) => {
    const ids = typeof where.id === "string" ? [where.id] : where.id.in;
    return ids.filter((id) => {
      const v = h.visibility[id];
      if (v === undefined) return false;
      if (where.printOrderItems && !h.ordered.has(id)) return false;
      if (where.publicVisibility === undefined) return true;
      return typeof where.publicVisibility === "string"
        ? v === where.publicVisibility
        : v !== where.publicVisibility.not;
    });
  };
  const row = (id: string) => ({
    id,
    galleryId: GALLERY,
    originalFilename: `${id.slice(-1)}.jpg`,
    publicVisibility: h.visibility[id],
    storageKey: `orig/${id}`,
    renditions: [{ storageKey: `thumb/${id}` }],
  });
  const fake = {
    gallery: { findFirst: async () => ({ id: GALLERY }) },
    file: {
      findFirst: async ({ where }: { where: Where }) => matching(where).map(row)[0] ?? null,
      findMany: async ({ where }: { where: Where }) => matching(where).map(row),
      update: async ({ where, data }: { where: Where; data: { publicVisibility: string } }) => {
        h.calls.push(`row ${data.publicVisibility}`);
        h.visibility[where.id as string] = data.publicVisibility;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: Where;
        data: { publicVisibility: string };
      }) => {
        const ids = matching(where);
        for (const id of ids) {
          h.calls.push(`row ${data.publicVisibility}`);
          h.visibility[id] = data.publicVisibility;
        }
        return { count: ids.length };
      },
    },
    $queryRaw: async (sql: TemplateStringsArray) => {
      if (sql.join("?").includes("FOR UPDATE")) h.beforeLock?.();
      return [];
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(fake),
  };
  return fake;
});

vi.mock("../db.js", () => ({ prisma: fakePrisma }));
vi.mock("../services/feature-flags.js", () => ({ isFeatureEnabled: async () => true }));
vi.mock("../services/storage.js", async (orig) => ({
  ...(await orig<typeof import("../services/storage.js")>()),
  deleteObject: async (key: string) => {
    h.calls.push(`storage ${key}`);
    if (h.storageDown) throw new Error("storage down");
  },
}));
vi.mock("../logger.js", () => ({ logger: { warn: h.warn, info: vi.fn(), error: vi.fn() } }));
vi.mock("../services/zip-cache.js", () => ({
  galleriesShowingFiles: async (id: string) => [id],
  invalidateZipCacheForGallery: vi.fn(),
}));
vi.mock("../services/audit.js", () => ({ logEvent: h.audit }));
vi.mock("../services/events.js", () => ({ publish: h.publish }));
vi.mock("../services/queue.js", () => ({ enqueue: vi.fn(), Queues: {} }));
vi.mock("../services/notifier.js", () => ({ notifyUploadReceived: vi.fn() }));
vi.mock("../services/usage.js", () => ({ checkStorageLimit: vi.fn() }));

import { registerUploadLinkRoutes } from "./upload-links.js";

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("session", null);
  app.addHook("onRequest", async (req) => {
    (req as { session: unknown }).session = { user: { id: "u1", role: "owner" } };
  });
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", role: "owner" } } as never;
  });
  await registerUploadLinkRoutes(app);
  await app.ready();
  return app;
}

async function post(path: string, payload: object = {}) {
  return (await buildApp()).inject({
    method: "POST",
    url: `/galleries/${GALLERY}${path}`,
    payload,
  });
}
const single = (id: string) => post(`/files/${id}/reject`);
const bulk = (...ids: string[]) => post("/uploads/reject-bulk", { fileIds: ids });
const removed = (id: string) => [`storage orig/${id}`, `storage thumb/${id}`];

beforeEach(() => {
  h.calls = [];
  h.visibility = {
    [PENDING]: "hidden",
    [VISIBLE]: "visible",
    [REJECTED]: "rejected",
    [ORDERED]: "hidden",
  };
  h.ordered = new Set([ORDERED]);
  h.beforeLock = null;
  h.storageDown = false;
  vi.clearAllMocks();
});

describe("POST /galleries/:id/files/:fileId/reject", () => {
  it("marks a pending upload rejected, then removes it from storage", async () => {
    const res = await single(PENDING);
    expect(res.statusCode).toBe(200);
    expect(h.calls).toEqual(["row rejected", ...removed(PENDING)]);
    expect(h.audit).toHaveBeenCalledTimes(1);
  });

  it("refuses a photo that is already visible", async () => {
    const res = await single(VISIBLE);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("file_not_pending");
    expect(h.calls).toEqual([]);
    expect(h.visibility[VISIBLE]).toBe("visible");
  });

  it("refuses an ordered photo", async () => {
    const res = await single(ORDERED);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      error: "file_has_print_orders",
      files: [{ id: ORDERED, filename: "4.jpg" }],
    });
    expect(h.calls).toEqual([]);
  });

  it("refuses when the upload was approved in the meantime", async () => {
    h.beforeLock = () => {
      h.visibility[PENDING] = "visible";
    };
    const res = await single(PENDING);
    expect(res.statusCode).toBe(409);
    expect(h.calls).toEqual([]);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("still answers a repeated reject with 200", async () => {
    expect((await single(REJECTED)).statusCode).toBe(200);
    expect(h.calls).toEqual([]);
  });

  it("logs the keys when storage could not be cleaned", async () => {
    h.storageDown = true;
    expect((await single(PENDING)).statusCode).toBe(200);
    expect(h.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        fileId: PENDING,
        storageKeys: [`orig/${PENDING}`, `thumb/${PENDING}`],
      }),
      "files.storage_orphaned"
    );
  });
});

describe("POST /galleries/:id/uploads/reject-bulk", () => {
  it("rejects the pending uploads and leaves visible photos alone", async () => {
    const res = await bulk(PENDING, VISIBLE, REJECTED);
    expect(res.json()).toEqual({ rejected: [PENDING] });
    expect(h.calls).toEqual(["row rejected", ...removed(PENDING)]);
    expect(h.visibility[VISIBLE]).toBe("visible");
  });

  it("refuses the whole call when an ordered photo is among them", async () => {
    const res = await bulk(PENDING, ORDERED);
    expect(res.statusCode).toBe(409);
    expect(res.json().files).toEqual([{ id: ORDERED, filename: "4.jpg" }]);
    expect(h.calls).toEqual([]);
  });

  it("skips an upload that was approved in the meantime", async () => {
    h.beforeLock = () => {
      h.visibility[PENDING] = "visible";
    };
    expect((await bulk(PENDING)).json()).toEqual({ rejected: [] });
    expect(h.calls).toEqual([]);
  });
});

describe("approving a rejected upload", () => {
  it("is refused, its original is gone", async () => {
    const res = await post(`/files/${REJECTED}/approve`);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("file_not_pending");
    expect(h.visibility[REJECTED]).toBe("rejected");
  });

  it("still approves a pending one", async () => {
    expect((await post(`/files/${PENDING}/approve`)).statusCode).toBe(200);
    expect(h.visibility[PENDING]).toBe("visible");
  });

  it("bulk: does not bring back an upload rejected in the meantime", async () => {
    const findMany = fakePrisma.file.findMany;
    vi.spyOn(fakePrisma.file, "findMany").mockImplementationOnce(async (args) => {
      const rows = await findMany(args);
      h.visibility[PENDING] = "rejected";
      return rows;
    });
    const res = await post("/uploads/approve-bulk", { fileIds: [PENDING] });
    expect(res.json()).toEqual({ approved: [] });
    expect(h.visibility[PENDING]).toBe("rejected");
    expect(h.publish).not.toHaveBeenCalled();
  });
});
