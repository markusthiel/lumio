import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The step between "completed" and "handed to the worker": the checked
 * object is copied from the key the client could write to, to a key nobody
 * outside ever gets a write address for.
 */

type Row = {
  id: string;
  galleryId: string;
  storageKey: string;
  sizeBytes: bigint;
  kind: string;
  status: string;
  publicVisibility: string;
  errorMessage: string | null;
  updatedAt: Date;
};
type Obj = { body: string; versionId?: string };

const h = vi.hoisted(() => ({
  rows: new Map<string, Row>(),
  objects: new Map<string, Obj>(),
  enqueue: vi.fn(),
  publish: vi.fn(),
  /** Runs right before a copy reads its source. */
  beforeCopy: null as null | (() => void),
  copy: vi.fn(),
  completeMultipart: vi.fn(),
  abortMultipart: vi.fn(),
}));

type Where = {
  id?: string;
  status?: string | { notIn: string[] };
  storageKey?: string | { startsWith: string } | { in: string[] };
  publicVisibility?: { not: string };
  updatedAt?: Date | { lt: Date };
};
function matches(r: Row, w: Where) {
  return (
    (w.id === undefined || r.id === w.id) &&
    (w.status === undefined ||
      (typeof w.status === "string" ? r.status === w.status : !w.status.notIn.includes(r.status))) &&
    (w.storageKey === undefined ||
      (typeof w.storageKey === "string"
        ? r.storageKey === w.storageKey
        : "in" in w.storageKey
          ? w.storageKey.in.includes(r.storageKey)
          : r.storageKey.startsWith(w.storageKey.startsWith))) &&
    (w.publicVisibility === undefined || r.publicVisibility !== w.publicVisibility.not) &&
    (w.updatedAt === undefined ||
      (w.updatedAt instanceof Date
        ? r.updatedAt.getTime() === w.updatedAt.getTime()
        : r.updatedAt < w.updatedAt.lt))
  );
}

vi.mock("../db.js", () => ({
  prisma: {
    file: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const r = h.rows.get(where.id);
        return r ? { ...r } : null;
      },
      findMany: async ({ where }: { where: Where }) =>
        [...h.rows.values()]
          .filter((r) => matches(r, where))
          .map((r) => ({ ...r, gallery: { tenantId: "t1" } })),
      updateMany: async ({ where, data }: { where: Where; data: Partial<Row> }) => {
        const hit = [...h.rows.values()].filter((r) => matches(r, where));
        for (const r of hit) Object.assign(r, { updatedAt: new Date() }, data);
        return { count: hit.length };
      },
    },
  },
}));
vi.mock("./storage.js", async (importActual) => {
  const actual = await importActual<typeof import("./storage.js")>();
  return {
    ...actual,
    headObject: async (key: string) => {
      const o = h.objects.get(key);
      return o
        ? { sizeBytes: BigInt(o.body.length), eTag: `"${o.body}"`, versionId: o.versionId }
        : null;
    },
    listIncomingObjects: async function* () {
      yield [...h.objects]
        .filter(([key]) => key.startsWith("incoming/"))
        .map(([key, o]) => ({ key, versionId: o.versionId, superseded: false }));
    },
    copyObject: h.copy,
    deleteObject: async (key: string, versionId?: string) => {
      const o = h.objects.get(key);
      if (o && (versionId === undefined || o.versionId === versionId)) h.objects.delete(key);
    },
    completeMultipartUpload: h.completeMultipart,
    abortMultipartUpload: h.abortMultipart,
  };
});
vi.mock("./queue.js", () => ({
  enqueue: h.enqueue,
  Queues: { FILE_PROCESSING: "files", VIDEO_PROCESSING: "videos" },
}));
vi.mock("./events.js", () => ({ publish: h.publish }));

import { incomingKey, MULTIPART_THRESHOLD } from "./storage.js";
import {
  assembleUpload,
  finalizeUpload,
  resumePendingUploads,
  startProcessing,
  takeOverDirectUpload,
} from "./upload-finalize.js";

const FINAL = "t/t1/g/g1/orig/f1/photo.jpg";
const IN = incomingKey(FINAL);

function put(key: string, body: string, versionId?: string) {
  h.objects.set(key, { body, versionId });
}
function addRow(over: Partial<Row> = {}): Row {
  const r: Row = {
    id: "f1",
    galleryId: "g1",
    storageKey: IN,
    sizeBytes: 3n,
    kind: "image",
    status: "processing",
    publicVisibility: "hidden",
    errorMessage: null,
    updatedAt: new Date(),
    ...over,
  };
  h.rows.set(r.id, r);
  return r;
}
const pending = (r: Row) => ({
  id: r.id,
  galleryId: r.galleryId,
  tenantId: "t1",
  storageKey: r.storageKey,
  sizeBytes: r.sizeBytes,
  kind: r.kind,
});
const s3Error = (name: string, status: number) =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

beforeEach(() => {
  h.rows.clear();
  h.objects.clear();
  h.beforeCopy = null;
  vi.clearAllMocks();
  h.enqueue.mockResolvedValue(undefined);
  h.copy.mockImplementation(async (o: { from: string; to: string; eTag: string }) => {
    h.beforeCopy?.();
    const src = h.objects.get(o.from);
    if (!src) throw s3Error("NoSuchKey", 404);
    if (`"${src.body}"` !== o.eTag) throw s3Error("PreconditionFailed", 412);
    put(o.to, src.body, "copy");
    return { versionId: "copy" };
  });
});

describe("finalizeUpload", () => {
  it("copies the checked object, switches the row, queues the worker, removes the source", async () => {
    const row = addRow();
    put(IN, "AAA", "v1");
    await finalizeUpload(pending(row));
    expect(h.objects.get(FINAL)?.body).toBe("AAA");
    expect(h.objects.has(IN)).toBe(false);
    expect(row.storageKey).toBe(FINAL);
    expect(row.status).toBe("processing");
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.enqueue).toHaveBeenCalledWith("files", {
      type: "process_file",
      fileId: "f1",
      tenantId: "t1",
      galleryId: "g1",
    });
  });

  it("a later write to the upload address does not reach the original", async () => {
    const row = addRow();
    put(IN, "AAA");
    await finalizeUpload(pending(row));
    put(IN, "BBB");
    expect(h.objects.get(row.storageKey)?.body).toBe("AAA");
  });

  it("checks again when the object is replaced between check and copy", async () => {
    const row = addRow();
    put(IN, "AAA");
    let once = true;
    h.beforeCopy = () => {
      if (once) put(IN, "BBB");
      once = false;
    };
    await finalizeUpload(pending(row));
    expect(h.copy.mock.calls.map(([o]) => o.eTag)).toEqual(['"AAA"', '"BBB"']);
    expect(h.objects.get(FINAL)?.body).toBe("BBB");
    expect(row.storageKey).toBe(FINAL);
  });

  it("rejects a replacement of another size instead of taking it", async () => {
    const row = addRow();
    put(IN, "AAA");
    h.beforeCopy = () => put(IN, "BBBBBB");
    await finalizeUpload(pending(row));
    expect(row.status).toBe("failed");
    expect(row.errorMessage).toBe("size_mismatch");
    expect(h.objects.size).toBe(0);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it("leaves the row for a later run when storage fails, and does not throw", async () => {
    const row = addRow();
    put(IN, "AAA");
    h.copy.mockRejectedValueOnce(s3Error("SlowDown", 503));
    await finalizeUpload(pending(row));
    expect(row).toMatchObject({ status: "processing", storageKey: IN });
    expect(h.objects.has(IN)).toBe(true);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ["deleted", () => h.rows.delete("f1")],
    ["rejected by the studio", () => (h.rows.get("f1")!.publicVisibility = "rejected")],
  ])("leaves no copy behind when the file was %s meanwhile", async (_n, act) => {
    const row = addRow();
    put(IN, "AAA");
    h.beforeCopy = act;
    await finalizeUpload(pending(row));
    expect(h.objects.has(FINAL)).toBe(false);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it("does nothing when another run has already finished", async () => {
    const row = addRow({ storageKey: FINAL, status: "ready" });
    put(FINAL, "AAA");
    await finalizeUpload({ ...pending(row), storageKey: IN });
    expect(row.status).toBe("ready");
    expect(h.objects.get(FINAL)?.body).toBe("AAA");
    expect(h.enqueue).not.toHaveBeenCalled();
  });
});

describe("a moved file the worker was not told about", () => {
  const JOB = ["files", { type: "process_file", fileId: "f1", tenantId: "t1", galleryId: "g1" }];
  const wait = (row: Row) => (row.updatedAt = new Date(Date.now() - 11 * 60_000));

  it("keeps the incoming object until the job is queued", async () => {
    const row = addRow();
    put(IN, "AAA");
    let atQueue: unknown;
    h.enqueue.mockImplementationOnce(async () => {
      atQueue = { storageKey: row.storageKey, source: h.objects.has(IN) };
    });
    await finalizeUpload(pending(row));
    // The worker reads the row, so it must name the final key by then. The
    // source is what an unqueued file is recognised by.
    expect(atQueue).toEqual({ storageKey: FINAL, source: true });
    expect(h.objects.has(IN)).toBe(false);
  });

  it("is queued again with the checked content, whatever the client stored since", async () => {
    const row = addRow();
    put(IN, "AAA");
    h.enqueue.mockRejectedValueOnce(new Error("redis down"));
    await finalizeUpload(pending(row));
    expect(row).toMatchObject({ status: "processing", storageKey: FINAL });
    put(IN, "BBB");

    await resumePendingUploads(); // not yet: the row has just changed
    expect(h.enqueue).toHaveBeenCalledTimes(1);

    wait(row);
    await resumePendingUploads();
    expect(h.enqueue.mock.calls[1]).toEqual(JOB);
    expect(h.copy).toHaveBeenCalledTimes(1);
    expect(row.storageKey).toBe(FINAL);
    expect(h.objects.get(FINAL)?.body).toBe("AAA");
    expect(h.objects.has(IN)).toBe(false);
  });

  it("stays at its final key when the job arrived although queueing failed", async () => {
    const row = addRow();
    put(IN, "AAA");
    h.enqueue.mockImplementationOnce(async () => {
      row.status = "ready"; // the worker was quick
      throw new Error("timeout");
    });
    await finalizeUpload(pending(row));
    put(IN, "BBB");
    row.publicVisibility = "visible";
    wait(row);
    await resumePendingUploads();
    expect(row).toMatchObject({ status: "ready", storageKey: FINAL });
    expect(h.objects.get(FINAL)?.body).toBe("AAA");
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.copy).toHaveBeenCalledTimes(1);
  });

  it("is tried again and again while the queue is down", async () => {
    const row = addRow({ storageKey: FINAL });
    put(IN, "AAA");
    wait(row);
    h.enqueue.mockRejectedValueOnce(new Error("redis down"));
    await resumePendingUploads();
    expect(h.objects.has(IN)).toBe(true);
    wait(row);
    await resumePendingUploads();
    expect(h.enqueue).toHaveBeenCalledTimes(2);
    expect(h.objects.has(IN)).toBe(false);
  });
});

describe("startProcessing", () => {
  it("has copied an incoming file when it returns", async () => {
    const row = addRow();
    put(IN, "AAA");
    await startProcessing(pending(row));
    expect(row.storageKey).toBe(FINAL);
    expect(h.objects.get(FINAL)?.body).toBe("AAA");
  });

  it("queues a file that is already under its final key directly", async () => {
    const row = addRow({ storageKey: FINAL, kind: "video" });
    await startProcessing(pending(row));
    expect(h.copy).not.toHaveBeenCalled();
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.enqueue).toHaveBeenCalledWith(
      "videos",
      expect.objectContaining({ type: "process_video", fileId: "f1" })
    );
  });
});

describe("resumePendingUploads", () => {
  const ago = (min: number) => new Date(Date.now() - min * 60_000);

  it("finishes copies that were interrupted, and only those", async () => {
    const idle = addRow({ updatedAt: ago(20) });
    put(IN, "AAA");
    const others = [
      addRow({ id: "f2", storageKey: "incoming/x/2", updatedAt: ago(1) }), // still running
      addRow({ id: "f3", storageKey: "incoming/x/3", updatedAt: ago(10), status: "uploading" }),
      addRow({ id: "f4", storageKey: "incoming/x/4", updatedAt: ago(10), status: "failed" }),
      addRow({ id: "f5", storageKey: "t/x/5", updatedAt: ago(10) }),
    ];
    await resumePendingUploads();
    expect(idle.storageKey).toBe(FINAL);
    expect(h.copy).toHaveBeenCalledTimes(1);
    expect(others.map((r) => r.status)).toEqual(["processing", "uploading", "failed", "processing"]);
  });
});

describe("takeOverDirectUpload (uploads started before incoming keys existed)", () => {
  it("moves a single upload to an incoming key whose final key was never handed out", async () => {
    const row = addRow({ storageKey: FINAL, status: "uploading" });
    put(FINAL, "AAA");
    const key = await takeOverDirectUpload(pending(row), { eTag: '"AAA"' });
    expect(row.storageKey).toBe(key);
    row.status = "processing";
    await finalizeUpload(pending(row));
    expect(row.storageKey).not.toBe(FINAL);
    // The old address can still be written to; the original is elsewhere.
    put(FINAL, "BBB");
    expect(h.objects.get(row.storageKey)?.body).toBe("AAA");
  });

  it("leaves a finished multipart upload where it is: its addresses are dead", async () => {
    const row = addRow({ storageKey: FINAL, sizeBytes: BigInt(MULTIPART_THRESHOLD) + 1n });
    expect(await takeOverDirectUpload(pending(row), { eTag: '"x"' })).toBe(FINAL);
    expect(h.copy).not.toHaveBeenCalled();
  });

  it("does not move a file that is past uploading", async () => {
    const row = addRow({ storageKey: FINAL, status: "ready" });
    put(FINAL, "AAA");
    await takeOverDirectUpload({ ...pending(row) }, { eTag: '"AAA"' });
    expect(row.storageKey).toBe(FINAL);
    expect(h.objects.get(FINAL)?.body).toBe("AAA");
  });

  it("does not touch an incoming key", async () => {
    const row = addRow({ status: "uploading" });
    expect(await takeOverDirectUpload(pending(row), { eTag: '"x"' })).toBe(IN);
    expect(h.copy).not.toHaveBeenCalled();
  });
});

describe("assembleUpload", () => {
  const parts = [{ partNumber: 1, eTag: "e1" }];

  it("fails the file and aborts the upload when the store refuses the parts", async () => {
    const row = addRow({ status: "uploading" });
    h.completeMultipart.mockRejectedValue(s3Error("InvalidPart", 400));
    expect(await assembleUpload(pending(row), "u1", parts)).toBe(false);
    expect(row).toMatchObject({ status: "failed", errorMessage: "multipart_complete_failed" });
    expect(h.abortMultipart).toHaveBeenCalledWith({ key: IN, uploadId: "u1" });
  });

  it("lets the size check decide when the upload is already assembled", async () => {
    const row = addRow({ status: "uploading" });
    h.completeMultipart.mockRejectedValue(s3Error("NoSuchUpload", 404));
    expect(await assembleUpload(pending(row), "u1", parts)).toBe(true);
    expect(row.status).toBe("uploading");
  });

  it("does not fail a file that a parallel request has taken", async () => {
    const row = addRow({ status: "processing" });
    h.completeMultipart.mockRejectedValue(s3Error("InvalidPart", 400));
    await assembleUpload(pending(row), "u1", parts);
    expect(row.status).toBe("processing");
  });
});
