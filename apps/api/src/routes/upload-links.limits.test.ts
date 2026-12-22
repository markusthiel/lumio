import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Per-link limits (maxFiles, maxBytesTotal) of public upload links.
 *
 * /uploads/init reserves the room (services/upload-link-limits.ts). At
 * /uploads/complete the limits, which may have been lowered since, hold: the
 * file is claimed (uploading -> processing) and the link counters are raised
 * with a conditional update in one transaction, so the counters can never
 * exceed the limits and a file is never counted twice.
 *
 * Prisma is replaced by a small in-memory fake whose $transaction restores
 * the state when the callback throws. It shows which statements run, with
 * which conditions, and that a failed step rolls back the others. It cannot
 * prove real atomicity under concurrency against Postgres; that needs a real
 * database.
 */

type State = {
  fileStatus: string;
  uploadCount: number;
  bytesUploaded: bigint;
  maxFiles: number | null;
  maxBytesTotal: bigint | null;
  linkDeleted: boolean;
};

const h = vi.hoisted(() => {
  const h = {
    state: {} as State,
    /** Status that file.findFirst reports; null = the current one. A stale
     *  "uploading" simulates a parallel request that read the file before
     *  this one claimed it. */
    readStatus: null as string | null,
    /** Declared (and verified) size of the file being completed. */
    fileSize: 30n,
    inTx: false,
    txCalls: 0,
    /** Statements run inside a transaction (name list). */
    txStatements: [] as string[],
    linkUpdateManyCalls: [] as Array<{ where: Record<string, unknown> }>,
    rejectCalls: [] as Array<{ file: { id: string }; rejection: Record<string, unknown>; fileStatusAtCall: string }>,
    enqueue: null as unknown as ReturnType<typeof vi.fn>,
    deleteObject: null as unknown as ReturnType<typeof vi.fn>,
  };
  return h;
});

const LINK_ID = "11111111-1111-1111-1111-111111111111";
const FILE_ID = "22222222-2222-2222-2222-222222222222";

function linkRow() {
  const s = h.state;
  return {
    id: LINK_ID,
    token: "tok",
    label: "Hochzeit",
    active: true,
    passwordHash: null,
    expiresAt: null,
    maxFiles: s.maxFiles,
    maxBytesTotal: s.maxBytesTotal,
    maxFileBytes: null,
    uploadCount: s.uploadCount,
    bytesUploaded: s.bytesUploaded,
    galleryId: "g1",
    gallery: {
      id: "g1",
      tenantId: "t1",
      status: "live",
      tenant: { maxUploadMib: null, uploadAllowedKinds: null, status: "active" },
    },
  };
}

function note(name: string) {
  if (h.inTx) h.txStatements.push(name);
}

const fakePrisma = vi.hoisted(() => ({}) as Record<string, unknown>);

Object.assign(fakePrisma, {
  uploadLink: {
    findUnique: async ({ where }: { where: { token?: string; id?: string } }) => {
      if (where.token !== undefined) return where.token === "tok" ? linkRow() : null;
      if (where.id === LINK_ID && !h.state.linkDeleted) return linkRow();
      return null;
    },
    // Used by the code on upstream/main.
    update: async ({ data }: { data: { bytesUploaded: { increment: bigint } } }) => {
      note("uploadLink.update");
      if (h.state.linkDeleted) throw new Error("Record to update not found.");
      h.state.uploadCount += 1;
      h.state.bytesUploaded += data.bytesUploaded.increment;
      return linkRow();
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: {
        id: string;
        uploadCount?: { lte: number };
        bytesUploaded?: { lte: bigint };
      };
      data: { uploadCount: { increment: number }; bytesUploaded: { increment: bigint } };
    }) => {
      note("uploadLink.updateMany");
      h.linkUpdateManyCalls.push({ where });
      const s = h.state;
      if (s.linkDeleted || where.id !== LINK_ID) return { count: 0 };
      if (where.uploadCount && !(s.uploadCount <= where.uploadCount.lte)) return { count: 0 };
      if (where.bytesUploaded && !(s.bytesUploaded <= where.bytesUploaded.lte)) {
        return { count: 0 };
      }
      s.uploadCount += data.uploadCount.increment;
      s.bytesUploaded += data.bytesUploaded.increment;
      return { count: 1 };
    },
  },
  file: {
    findFirst: async () => ({
      id: FILE_ID,
      storageKey: `orig/${FILE_ID}`,
      sizeBytes: h.fileSize,
      kind: "image",
      status: h.readStatus ?? h.state.fileStatus,
      originalFilename: "img.jpg",
    }),
    findUnique: async () => ({ id: FILE_ID, status: h.state.fileStatus }),
    update: async ({ data }: { data: { status?: string } }) => {
      note("file.update");
      if (data.status) h.state.fileStatus = data.status;
      return {};
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: { id: string; status?: string };
      data: { status?: string };
    }) => {
      note("file.updateMany");
      if (where.id !== FILE_ID) return { count: 0 };
      if (where.status !== undefined && where.status !== h.state.fileStatus) return { count: 0 };
      if (data.status) h.state.fileStatus = data.status;
      return { count: 1 };
    },
  },
  $transaction: async (fn: unknown) => {
    if (typeof fn !== "function") throw new Error("only interactive transactions are faked");
    h.txCalls++;
    const snapshot = { ...h.state };
    h.inTx = true;
    try {
      return await fn(fakePrisma);
    } catch (err) {
      h.state = snapshot;
      throw err;
    } finally {
      h.inTx = false;
    }
  },
});

vi.mock("../services/feature-flags.js", () => ({
  isFeatureEnabled: async () => true,
}));

vi.mock("../db.js", () => ({ prisma: fakePrisma }));

vi.mock("../services/storage.js", () => {
  h.deleteObject = vi.fn(async () => {});
  return {
    originalKey: ({ fileId }: { fileId: string }) => `orig/${fileId}`,
    incomingKey: (key: string) => `incoming/${key}`,
    presignPut: async () => "https://s3.example/put",
    createMultipartUpload: async () => ({ uploadId: "mp1" }),
    presignUploadPart: async () => "https://s3.example/part",
    numberOfParts: () => 1,
    chunkSizeBytes: () => 8 * 1024 * 1024,
    PRESIGN_PUT_TTL: 3600,
    MULTIPART_THRESHOLD: 100 * 1024 * 1024,
    deleteObject: h.deleteObject,
  };
});

vi.mock("../services/upload-verify.js", () => ({
  // The stored object matches the declaration; its version is "v9".
  checkUploadedSize: async () => ({ ok: true, versionId: "v9" }),
  rejectUpload: async (file: { id: string }, rejection: Record<string, unknown>) => {
    h.rejectCalls.push({ file, rejection, fileStatusAtCall: h.state.fileStatus });
    h.state.fileStatus = "failed";
    return true;
  },
}));
vi.mock("../services/upload-finalize.js", () => {
  h.enqueue = vi.fn(async () => {});
  return {
    assembleUpload: async () => true,
    takeOverDirectUpload: async (file: { storageKey: string }) => file.storageKey,
    startProcessing: h.enqueue,
  };
});
vi.mock("../services/notifier.js", () => ({ notifyUploadReceived: async () => {} }));
vi.mock("../services/events.js", () => ({ publish: () => {} }));
vi.mock("../services/audit.js", () => ({ logEvent: async () => {} }));
vi.mock("../services/usage.js", () => ({ checkStorageLimit: async () => ({ ok: true }) }));

import { registerUploadLinkRoutes } from "./upload-links.js";

function setFileSize(n: bigint) {
  h.fileSize = n;
}

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  await registerUploadLinkRoutes(app);
  await app.ready();
  return app;
}

async function complete(app: Awaited<ReturnType<typeof buildApp>>) {
  return app.inject({
    method: "POST",
    url: "/u/tok/uploads/complete",
    payload: { fileId: FILE_ID },
  });
}

beforeEach(() => {
  h.state = {
    fileStatus: "uploading",
    uploadCount: 0,
    bytesUploaded: 0n,
    maxFiles: null,
    maxBytesTotal: null,
    linkDeleted: false,
  };
  h.readStatus = null;
  h.inTx = false;
  h.txCalls = 0;
  h.txStatements = [];
  h.linkUpdateManyCalls = [];
  h.rejectCalls = [];
  h.enqueue.mockClear();
  h.deleteObject.mockClear();
  setFileSize(30n);
});

describe("POST /u/:token/uploads/complete — per-link limits", () => {
  it("rejects a file beyond maxFiles: 403, object removed, nothing enqueued", async () => {
    // Init passed while the link still had room; parallel uploads filled it.
    h.state.maxFiles = 2;
    h.state.uploadCount = 2;
    h.state.bytesUploaded = 60n;
    const app = await buildApp();

    const res = await complete(app);

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: "link_file_limit_reached", fileId: FILE_ID });
    // Same human-readable text as init, so the upload page does not show the bare code.
    expect(res.json().message).toMatch(/Dateien insgesamt/);
    expect(h.rejectCalls).toHaveLength(1);
    expect(h.rejectCalls[0].file.id).toBe(FILE_ID);
    expect(h.rejectCalls[0].rejection).toMatchObject({
      ok: false,
      error: "link_file_limit_reached",
      actualBytes: 30n,
      // The version checkUploadedSize saw, so a versioned bucket does not
      // keep the object behind a delete marker.
      versionId: "v9",
    });
    // The claim was rolled back before the file was rejected.
    expect(h.rejectCalls[0].fileStatusAtCall).toBe("uploading");
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.state.uploadCount).toBe(2);
    expect(h.state.bytesUploaded).toBe(60n);
    await app.close();
  });

  it("accepts a file that exactly fills maxBytesTotal and rejects the next one", async () => {
    h.state.maxBytesTotal = 100n;
    h.state.bytesUploaded = 70n;
    h.state.uploadCount = 5;
    const app = await buildApp();

    const ok = await complete(app);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ fileId: FILE_ID, status: "processing" });
    expect(h.state.bytesUploaded).toBe(100n);
    expect(h.state.uploadCount).toBe(6);
    expect(h.enqueue).toHaveBeenCalledTimes(1);

    // Next file, 1 byte over.
    h.state.fileStatus = "uploading";
    setFileSize(1n);
    const full = await complete(app);
    expect(full.statusCode).toBe(403);
    expect(full.json().error).toBe("link_size_limit_reached");
    expect(full.json().message).toMatch(/Limit erreicht/);
    expect(h.rejectCalls).toHaveLength(1);
    expect(h.rejectCalls[0].rejection.error).toBe("link_size_limit_reached");
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.state.bytesUploaded).toBe(100n);
    expect(h.state.uploadCount).toBe(6);
    await app.close();
  });

  it("reports the file limit when both limits are exhausted", async () => {
    h.state.maxFiles = 1;
    h.state.uploadCount = 1;
    h.state.maxBytesTotal = 10n;
    h.state.bytesUploaded = 10n;
    const app = await buildApp();
    const res = await complete(app);
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("link_file_limit_reached");
    await app.close();
  });

  it("does not restrict a null maxFiles while maxBytesTotal still applies", async () => {
    h.state.uploadCount = 1_000_000;
    h.state.maxBytesTotal = 50n;
    const app = await buildApp();

    const first = await complete(app);
    h.state.fileStatus = "uploading";
    const second = await complete(app);

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(403);
    expect(second.json().error).toBe("link_size_limit_reached");
    expect(h.state.uploadCount).toBe(1_000_001);
    expect(h.linkUpdateManyCalls[0].where).toEqual({
      id: LINK_ID,
      bytesUploaded: { lte: 20n },
    });
    await app.close();
  });

  it("does not restrict a null maxBytesTotal while maxFiles still applies", async () => {
    h.state.bytesUploaded = 10n ** 15n;
    h.state.maxFiles = 3;
    h.state.uploadCount = 2;
    setFileSize(10n ** 12n);
    const app = await buildApp();

    const first = await complete(app);
    h.state.fileStatus = "uploading";
    const second = await complete(app);

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(403);
    expect(second.json().error).toBe("link_file_limit_reached");
    expect(h.state.bytesUploaded).toBe(10n ** 15n + 10n ** 12n);
    expect(h.linkUpdateManyCalls[0].where).toEqual({
      id: LINK_ID,
      uploadCount: { lte: 2 },
    });
    await app.close();
  });

  it("counts a file only once when it is completed twice", async () => {
    // Both requests read the file while it was still "uploading".
    h.readStatus = "uploading";
    h.state.maxFiles = 10;
    const app = await buildApp();

    const first = await complete(app);
    const second = await complete(app);

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ fileId: FILE_ID, status: "processing" });
    expect(h.state.uploadCount).toBe(1);
    expect(h.state.bytesUploaded).toBe(30n);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.rejectCalls).toHaveLength(0);
    await app.close();
  });

  it("leaves the counters untouched when the file claim fails", async () => {
    // A parallel request already moved the file on after this one read it.
    h.readStatus = "uploading";
    h.state.fileStatus = "failed";
    const app = await buildApp();

    const res = await complete(app);

    expect(h.state.uploadCount).toBe(0);
    expect(h.state.bytesUploaded).toBe(0n);
    expect(h.state.fileStatus).toBe("failed");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ fileId: FILE_ID, status: "failed" });
    expect(h.linkUpdateManyCalls).toHaveLength(0);
    expect(h.enqueue).not.toHaveBeenCalled();
    await app.close();
  });

  it("claims the file and raises the counters in one transaction", async () => {
    h.state.maxFiles = 5;
    const app = await buildApp();
    expect((await complete(app)).statusCode).toBe(200);
    expect(h.txCalls).toBe(1);
    expect(h.txStatements).toEqual(["file.updateMany", "uploadLink.updateMany"]);
    expect(h.state.fileStatus).toBe("processing");
    await app.close();
  });

  it("does not delete the object or report a limit when the link is gone", async () => {
    h.state.maxFiles = 5;
    h.state.linkDeleted = true; // deleted after the request loaded it
    const app = await buildApp();

    const res = await complete(app);

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe("not_found_or_expired");
    expect(h.rejectCalls).toHaveLength(0);
    expect(h.deleteObject).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
    // The claim was rolled back; the file stays as it was.
    expect(h.state.fileStatus).toBe("uploading");
    await app.close();
  });
});
