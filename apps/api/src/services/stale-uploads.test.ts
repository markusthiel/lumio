import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  findMany,
  deleteMany,
  headObject,
  deleteObject,
  abortUploads,
  listUploads,
  publish,
  warn,
  info,
} = vi.hoisted(() => ({
  findMany: vi.fn(),
  deleteMany: vi.fn(),
  headObject: vi.fn(),
  deleteObject: vi.fn(),
  abortUploads: vi.fn(),
  listUploads: vi.fn(),
  publish: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock("../db.js", () => ({
  prisma: { file: { findMany, deleteMany } },
}));
vi.mock("./storage.js", async (importActual) => ({
  MULTIPART_THRESHOLD: 100 * 1024 * 1024,
  PRESIGN_PUT_TTL: 3600,
  isUnsupported: (await importActual<typeof import("./storage.js")>()).isUnsupported,
  headObject,
  deleteObject,
  abortMultipartUploadsForKey: abortUploads,
  listMultipartUploadIds: listUploads,
}));
vi.mock("./events.js", () => ({ publish }));
vi.mock("../logger.js", () => ({ logger: { warn, info } }));

import {
  cleanupStaleUploads,
  STALE_UPLOAD_AGE_MS,
  STALE_UPLOAD_MAX_STORAGE_ERRORS,
} from "./stale-uploads.js";

const NOW = new Date("2026-12-21T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

type Row = {
  id: string;
  galleryId: string;
  tenantId: string;
  storageKey: string;
  sizeBytes: bigint;
  status: string;
  createdAt: Date;
  updatedAt: Date;
};

/** A row whose last activity (updatedAt) was `ageMs` ago. */
function row(id: string, ageMs: number, status = "uploading"): Row {
  return {
    id,
    galleryId: `g-${id}`,
    tenantId: `t-${id}`,
    storageKey: `t/1/g/g-${id}/orig/${id}/photo.jpg`,
    sizeBytes: 1000n,
    status,
    createdAt: new Date(NOW.getTime() - ageMs),
    updatedAt: new Date(NOW.getTime() - ageMs),
  };
}

const OLD = STALE_UPLOAD_AGE_MS + 60_000;

type Where = {
  id?: string | { notIn: string[] };
  status?: string;
  updatedAt?: { lt: Date };
  createdAt?: { lt: Date };
};

/** A tiny in-memory files table behind the prisma mocks, so the where
 *  clauses the code sends are what decides the outcome. */
function useTable(rows: Row[]) {
  const table = new Map(rows.map((r) => [r.id, { ...r }]));
  const matches = (r: Row, w: Where) =>
    (w.id === undefined ||
      (typeof w.id === "string" ? r.id === w.id : !w.id.notIn.includes(r.id))) &&
    (w.status === undefined || r.status === w.status) &&
    (w.updatedAt === undefined || r.updatedAt < w.updatedAt.lt) &&
    (w.createdAt === undefined || r.createdAt < w.createdAt.lt);

  findMany.mockImplementation(async (args: { where: Where; take: number }) =>
    [...table.values()]
      .filter((r) => matches(r, args.where))
      .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
      .slice(0, args.take)
      .map(({ id, galleryId, storageKey, sizeBytes, tenantId }) => ({
        id,
        galleryId,
        storageKey,
        sizeBytes,
        gallery: { tenantId },
      }))
  );
  deleteMany.mockImplementation(async (args: { where: Where }) => {
    let count = 0;
    for (const r of [...table.values()]) {
      if (matches(r, args.where)) {
        table.delete(r.id);
        count++;
      }
    }
    return { count };
  });
  return table;
}

/** Like prisma.file.update({ where: { id } }) in the complete routes: no
 *  status condition, and a missing row throws (Prisma P2025). */
function updateById(table: Map<string, Row>, id: string, data: Partial<Row>) {
  const r = table.get(id);
  if (!r) throw Object.assign(new Error("Record to update not found."), { code: "P2025" });
  Object.assign(r, data, { updatedAt: NOW });
  return r;
}

/** A small fake bucket behind the storage mocks: stored objects (with
 *  version) and open multipart uploads per key. */
function useStore() {
  const objects = new Map<string, string>();
  const uploads = new Map<string, string[]>();
  headObject.mockImplementation(async (key: string) => {
    const v = objects.get(key);
    return v ? { sizeBytes: 10n, versionId: v } : null;
  });
  deleteObject.mockImplementation(async (key: string, versionId?: string) => {
    if (objects.get(key) === versionId) objects.delete(key);
  });
  listUploads.mockImplementation(async (key: string) => [...(uploads.get(key) ?? [])]);
  abortUploads.mockImplementation(async (key: string) => {
    const n = uploads.get(key)?.length ?? 0;
    uploads.delete(key);
    return n;
  });
  return { objects, uploads };
}

/** The order of every database and storage mutation, across mocks. */
function callOrder(...mocks: ReturnType<typeof vi.fn>[]) {
  return mocks
    .flatMap((m) => m.mock.invocationCallOrder.map((n) => [n, m.getMockName()] as const))
    .sort((a, b) => a[0] - b[0])
    .map(([, name]) => name);
}

beforeEach(() => {
  vi.resetAllMocks();
  findMany.mockName("findMany");
  deleteMany.mockName("deleteMany");
  headObject.mockName("headObject");
  deleteObject.mockName("deleteObject");
  abortUploads.mockName("abortUploads");
  listUploads.mockName("listUploads");
});

describe("cleanupStaleUploads", () => {
  it("probes storage, deletes the row first, then aborts the multipart upload and deletes the object", async () => {
    const table = useTable([row("a", OLD)]);
    const key = table.get("a")!.storageKey;
    const store = useStore();
    store.objects.set(key, "v1");
    store.uploads.set(key, ["u1"]);

    const res = await cleanupStaleUploads(NOW);

    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        id: "a",
        status: "uploading",
        updatedAt: { lt: new Date(NOW.getTime() - STALE_UPLOAD_AGE_MS) },
      },
    });
    expect(abortUploads).toHaveBeenCalledWith(key);
    expect(deleteObject).toHaveBeenCalledWith(key, "v1");
    // Storage is only read before the row is gone, and only changed after.
    const order = callOrder(headObject, listUploads, deleteMany, abortUploads, deleteObject);
    const rowGone = order.indexOf("deleteMany");
    expect(order.slice(0, rowGone)).toEqual(["headObject", "listUploads"]);
    expect(order.slice(rowGone + 1)).toContain("abortUploads");
    expect(order.slice(rowGone + 1)).toContain("deleteObject");
    expect(table.has("a")).toBe(false);
    expect(store.objects.size).toBe(0);
    expect(store.uploads.size).toBe(0);
    expect(publish).toHaveBeenCalledWith("g-a", { type: "file.deleted", fileId: "a" });
    expect(res).toEqual({ removed: 1, failed: 0, skipped: 0, orphaned: 0 });
  });

  it("gives up after 7 days without activity, measured from updatedAt", async () => {
    const table = useTable([row("recent", STALE_UPLOAD_AGE_MS - 60_000), row("old", OLD)]);
    useStore();

    await cleanupStaleUploads(NOW);

    expect(STALE_UPLOAD_AGE_MS).toBe(7 * DAY);
    expect(findMany.mock.calls[0][0].where).toMatchObject({
      status: "uploading",
      updatedAt: { lt: new Date(NOW.getTime() - STALE_UPLOAD_AGE_MS) },
    });
    expect(findMany.mock.calls[0][0].where).not.toHaveProperty("createdAt");
    expect(table.get("recent")?.status).toBe("uploading");
    expect(table.has("old")).toBe(false);
  });

  it("keeps an upload that was created long ago but showed activity recently", async () => {
    // A batch initialised up front: created 10 days ago, URLs re-signed today.
    const busy = { ...row("busy", 10 * DAY), updatedAt: new Date(NOW.getTime() - 60_000) };
    const table = useTable([busy]);
    useStore();

    const res = await cleanupStaleUploads(NOW);

    expect(table.has("busy")).toBe(true);
    expect(headObject).not.toHaveBeenCalled();
    expect(res).toEqual({ removed: 0, failed: 0, skipped: 0, orphaned: 0 });
  });

  it("leaves files in other statuses alone", async () => {
    const table = useTable([
      row("p", OLD, "processing"),
      row("r", OLD, "ready"),
      row("f", OLD, "failed"),
    ]);
    useStore();

    const res = await cleanupStaleUploads(NOW);

    expect(table.size).toBe(3);
    expect(deleteMany).not.toHaveBeenCalled();
    expect(headObject).not.toHaveBeenCalled();
    expect(deleteObject).not.toHaveBeenCalled();
    expect(abortUploads).not.toHaveBeenCalled();
    expect(res).toEqual({ removed: 0, failed: 0, skipped: 0, orphaned: 0 });
  });

  it("changes nothing in storage and publishes nothing when the row delete matches no row", async () => {
    const table = useTable([row("a", OLD)]);
    const key = table.get("a")!.storageKey;
    const store = useStore();
    store.objects.set(key, "v1");
    // Complete moves the row on while the sweeper probes storage.
    headObject.mockImplementationOnce(async () => {
      updateById(table, "a", { status: "processing" });
      return { sizeBytes: 10n, versionId: "v1" };
    });

    const res = await cleanupStaleUploads(NOW);

    expect(deleteMany).toHaveBeenCalledTimes(1);
    expect(abortUploads).not.toHaveBeenCalled();
    expect(deleteObject).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(table.get("a")?.status).toBe("processing");
    expect(store.objects.get(key)).toBe("v1");
    expect(res).toEqual({ removed: 0, failed: 0, skipped: 1, orphaned: 0 });
  });

  it("does not delete the row while storage cannot be probed, and stops the run after repeated storage errors", async () => {
    const table = useTable(Array.from({ length: 6 }, (_, i) => row(`f${i}`, OLD + i)));
    useStore();
    headObject.mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED"), { name: "Error" }));

    const res = await cleanupStaleUploads(NOW);

    expect(STALE_UPLOAD_MAX_STORAGE_ERRORS).toBe(3);
    expect(headObject).toHaveBeenCalledTimes(STALE_UPLOAD_MAX_STORAGE_ERRORS);
    expect(deleteMany).not.toHaveBeenCalled();
    expect(abortUploads).not.toHaveBeenCalled();
    expect(deleteObject).not.toHaveBeenCalled();
    expect(table.size).toBe(6);
    expect(res).toEqual({ removed: 0, failed: 3, skipped: 0, orphaned: 0 });
    // One line per failed file plus one for stopping, not one per file in the backlog.
    expect(warn.mock.calls.length).toBeLessThanOrEqual(STALE_UPLOAD_MAX_STORAGE_ERRORS + 1);
    expect(warn.mock.calls.map((c) => c[1])).toContain("sweeper.stale_uploads.storage_unavailable");
  });

  it("only stops on consecutive storage errors; a success in between resets the count", async () => {
    const table = useTable(Array.from({ length: 6 }, (_, i) => row(`f${i}`, OLD + 10 - i)));
    useStore();
    // f0 and f1 fail, f2 works, f3 and f4 fail, f5 works.
    headObject.mockImplementation(async (key: string) => {
      if (/\/(f0|f1|f3|f4)\//.test(key)) throw new Error("SlowDown");
      return null;
    });

    const res = await cleanupStaleUploads(NOW);

    expect(res).toEqual({ removed: 2, failed: 4, skipped: 0, orphaned: 0 });
    expect([...table.keys()].sort()).toEqual(["f0", "f1", "f3", "f4"]);
  });

  it("treats a transient error in the multipart listing as a storage error and keeps the row", async () => {
    const table = useTable([row("a", OLD)]);
    useStore();
    listUploads.mockRejectedValue(Object.assign(new Error("slow down"), { name: "SlowDown" }));

    const res = await cleanupStaleUploads(NOW);

    expect(deleteMany).not.toHaveBeenCalled();
    expect(table.has("a")).toBe(true);
    expect(res).toEqual({ removed: 0, failed: 1, skipped: 0, orphaned: 0 });
  });

  it("still removes single-PUT leftovers when the store cannot list multipart uploads, and says so once", async () => {
    const table = useTable([row("a", OLD + 1), row("b", OLD)]);
    const store = useStore();
    store.objects.set(table.get("a")!.storageKey, "va");
    store.objects.set(table.get("b")!.storageKey, "vb");
    listUploads.mockRejectedValue(
      Object.assign(new Error("not implemented"), {
        name: "NotImplemented",
        $metadata: { httpStatusCode: 501 },
      })
    );

    const res = await cleanupStaleUploads(NOW);

    expect(table.size).toBe(0);
    expect(store.objects.size).toBe(0);
    expect(listUploads).toHaveBeenCalledTimes(1);
    expect(abortUploads).not.toHaveBeenCalled();
    const unsupported = warn.mock.calls.filter(
      (c) => c[1] === "sweeper.stale_uploads.multipart_unsupported"
    );
    expect(unsupported).toHaveLength(1);
    expect(res).toEqual({ removed: 2, failed: 0, skipped: 0, orphaned: 0 });
  });

  it("keeps the row of a multipart-sized file when the store cannot list multipart uploads", async () => {
    // Its parts cannot be found or aborted; the row is the only pointer
    // to the key, so it must not be dropped.
    const table = useTable([row("big", OLD + 1), row("small", OLD)]);
    table.get("big")!.sizeBytes = 500n * 1024n * 1024n;
    const store = useStore();
    store.objects.set(table.get("small")!.storageKey, "vs");
    listUploads.mockRejectedValue(
      Object.assign(new Error("Access Denied"), {
        name: "AccessDenied",
        $metadata: { httpStatusCode: 403 },
      })
    );

    const res = await cleanupStaleUploads(NOW);

    expect(table.has("big")).toBe(true);
    expect(table.has("small")).toBe(false);
    expect(store.objects.size).toBe(0);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ removed: 1, failed: 1, skipped: 0, orphaned: 0 });
  });

  it("treats an access-denied listing as unsupported, not as an outage", async () => {
    const table = useTable([row("a", OLD)]);
    useStore();
    listUploads.mockRejectedValue(
      Object.assign(new Error("Access Denied"), {
        name: "AccessDenied",
        $metadata: { httpStatusCode: 403 },
      })
    );

    const res = await cleanupStaleUploads(NOW);

    expect(table.size).toBe(0);
    expect(res.removed).toBe(1);
  });

  it("still deletes the object when aborting the multipart upload fails, and logs the orphaned parts", async () => {
    const table = useTable([row("a", OLD)]);
    const key = table.get("a")!.storageKey;
    const store = useStore();
    store.objects.set(key, "v1");
    abortUploads.mockRejectedValue(new Error("InternalError"));

    const res = await cleanupStaleUploads(NOW);

    expect(table.has("a")).toBe(false);
    expect(deleteObject).toHaveBeenCalledWith(key, "v1");
    expect(store.objects.size).toBe(0);
    const orphan = warn.mock.calls.find((c) => c[1] === "sweeper.stale_uploads.orphaned");
    expect(orphan?.[0]).toMatchObject({
      tenantId: "t-a",
      galleryId: "g-a",
      fileId: "a",
      storageKey: key,
      orphaned: ["multipart_parts"],
    });
    expect(publish).toHaveBeenCalledWith("g-a", { type: "file.deleted", fileId: "a" });
    expect(res).toEqual({ removed: 1, failed: 0, skipped: 0, orphaned: 1 });
  });

  it("still aborts the multipart upload when deleting the object fails, and logs the orphaned object", async () => {
    const table = useTable([row("a", OLD)]);
    const key = table.get("a")!.storageKey;
    const store = useStore();
    store.objects.set(key, "v1");
    store.uploads.set(key, ["u1"]);
    deleteObject.mockRejectedValue(new Error("InternalError"));

    const res = await cleanupStaleUploads(NOW);

    expect(table.has("a")).toBe(false);
    expect(abortUploads).toHaveBeenCalledWith(key);
    expect(store.uploads.size).toBe(0);
    const orphan = warn.mock.calls.find((c) => c[1] === "sweeper.stale_uploads.orphaned");
    expect(orphan?.[0]).toMatchObject({
      tenantId: "t-a",
      galleryId: "g-a",
      fileId: "a",
      storageKey: key,
      orphaned: ["object"],
    });
    expect(res).toEqual({ removed: 1, failed: 0, skipped: 0, orphaned: 1 });
  });

  it("removes the row without a delete call when nothing was stored", async () => {
    const table = useTable([row("a", OLD)]);
    useStore();

    const res = await cleanupStaleUploads(NOW);

    expect(table.size).toBe(0);
    expect(deleteObject).not.toHaveBeenCalled();
    expect(res).toEqual({ removed: 1, failed: 0, skipped: 0, orphaned: 0 });
  });

  it("removes a row with an empty storage key without touching storage", async () => {
    const table = useTable([{ ...row("a", OLD), storageKey: "" }]);
    useStore();

    const res = await cleanupStaleUploads(NOW);

    expect(table.size).toBe(0);
    expect(headObject).not.toHaveBeenCalled();
    expect(listUploads).not.toHaveBeenCalled();
    expect(abortUploads).not.toHaveBeenCalled();
    expect(deleteObject).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledWith("g-a", { type: "file.deleted", fileId: "a" });
    expect(res).toEqual({ removed: 1, failed: 0, skipped: 0, orphaned: 0 });
  });

  it("keeps to the batch size and the number of batches per run", async () => {
    const table = useTable(Array.from({ length: 10 }, (_, i) => row(`f${i}`, OLD + i)));
    useStore();

    const res = await cleanupStaleUploads(NOW, { batchSize: 3, maxBatches: 2 });

    for (const call of findMany.mock.calls) expect(call[0].take).toBe(3);
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(res.removed).toBe(6);
    expect(table.size).toBe(4);
  });

  it("does not pick a file that failed earlier in the same run again", async () => {
    useTable([row("a", OLD)]);
    useStore();
    headObject.mockRejectedValue(new Error("down"));

    const res = await cleanupStaleUploads(NOW, { batchSize: 1, maxBatches: 5 });

    expect(headObject).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ removed: 0, failed: 1, skipped: 0, orphaned: 0 });
  });

  it("counts a failing row delete as failed and touches no storage", async () => {
    const table = useTable([row("a", OLD)]);
    const store = useStore();
    store.objects.set(table.get("a")!.storageKey, "v1");
    deleteMany.mockRejectedValue(new Error("db down"));

    const res = await cleanupStaleUploads(NOW);

    expect(abortUploads).not.toHaveBeenCalled();
    expect(deleteObject).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(res).toEqual({ removed: 0, failed: 1, skipped: 0, orphaned: 0 });
  });

  it("does not throw when the database is unavailable", async () => {
    findMany.mockRejectedValue(new Error("db down"));
    await expect(cleanupStaleUploads(NOW)).resolves.toEqual({
      removed: 0,
      failed: 0,
      skipped: 0,
      orphaned: 0,
    });
  });
});

describe("cleanupStaleUploads racing with /uploads/complete", () => {
  it("single PUT: a complete that read 'uploading' before the sweep cannot succeed afterwards", async () => {
    const table = useTable([row("a", OLD)]);
    const key = table.get("a")!.storageKey;
    const store = useStore();
    store.objects.set(key, "v1");

    // The complete route has read the row (status "uploading") ...
    const seen = { ...table.get("a")! };
    expect(seen.status).toBe("uploading");
    // ... then the sweeper runs ...
    const res = await cleanupStaleUploads(NOW);
    expect(res.removed).toBe(1);
    expect(store.objects.size).toBe(0);
    // ... and the route's update by id fails: the client gets an error, not 200.
    expect(() => updateById(table, seen.id, { status: "processing" })).toThrow(
      /not found/
    );
  });

  it("multipart: an upload aborted by the sweep fails at complete, and the route's 'failed' update fails too", async () => {
    const table = useTable([row("a", OLD)]);
    const key = table.get("a")!.storageKey;
    const store = useStore();
    store.uploads.set(key, ["u1"]);

    const seen = { ...table.get("a")! };
    await cleanupStaleUploads(NOW);

    // completeMultipartUpload on an aborted upload: NoSuchUpload.
    const completeMultipart = () => {
      if (!(store.uploads.get(key) ?? []).includes("u1")) {
        throw Object.assign(new Error("NoSuchUpload"), { name: "NoSuchUpload" });
      }
    };
    expect(completeMultipart).toThrow("NoSuchUpload");
    // The route then marks the row failed by id, which throws as well → 500.
    expect(() => updateById(table, seen.id, { status: "failed" })).toThrow(/not found/);
    expect(store.objects.size).toBe(0);
  });

  it("multipart: an upload completed between the probe and the abort is still deleted, and complete cannot answer 200", async () => {
    const table = useTable([row("a", OLD)]);
    const key = table.get("a")!.storageKey;
    const store = useStore();
    store.uploads.set(key, ["u1"]);
    const seen = { ...table.get("a")! };
    // The route's completeMultipartUpload lands right after the row delete,
    // before the sweeper aborts: the parts become an object.
    deleteMany.mockImplementationOnce(async (args: { where: Where }) => {
      const hit = table.get(args.where.id as string);
      table.delete(args.where.id as string);
      store.uploads.delete(key);
      store.objects.set(key, "v-completed");
      return { count: hit ? 1 : 0 };
    });

    const res = await cleanupStaleUploads(NOW);

    expect(res.removed).toBe(1);
    expect(store.objects.size).toBe(0);
    expect(deleteObject).toHaveBeenCalledWith(key, "v-completed");
    expect(() => updateById(table, seen.id, { status: "processing" })).toThrow(/not found/);
  });

  it("a complete that moves the row on before the row delete keeps its file", async () => {
    const table = useTable([row("a", OLD)]);
    const key = table.get("a")!.storageKey;
    const store = useStore();
    store.objects.set(key, "v1");
    listUploads.mockImplementationOnce(async () => {
      updateById(table, "a", { status: "processing" });
      return [];
    });

    const res = await cleanupStaleUploads(NOW);

    expect(res).toEqual({ removed: 0, failed: 0, skipped: 1, orphaned: 0 });
    expect(store.objects.get(key)).toBe("v1");
    expect(table.get("a")?.status).toBe("processing");
  });
});
