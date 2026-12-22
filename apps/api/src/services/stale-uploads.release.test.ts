import { beforeEach, describe, expect, it, vi } from "vitest";

/** Giving back the room (link limits, storage quota) of uploads that can no
 *  longer store anything. */
type Row = {
  id: string;
  galleryId: string;
  uploadLinkId: string;
  storageKey: string;
  sizeBytes: bigint;
  status: string;
  errorMessage: string | null;
  updatedAt: Date;
};
const h = vi.hoisted(() => ({
  rows: new Map<string, Row>(),
  objects: new Set<string>(),
  headObject: vi.fn(),
  abort: vi.fn(),
}));

type Where = {
  id?: string | { notIn: string[] };
  uploadLinkId?: string;
  status?: string;
  errorMessage?: { in: string[] };
  sizeBytes?: { gt: bigint };
  updatedAt?: { lt: Date };
  OR?: Where[];
};
const matches = (r: Row, w: Where): boolean =>
  (w.id === undefined || (typeof w.id === "string" ? r.id === w.id : !w.id.notIn.includes(r.id))) &&
  (w.uploadLinkId === undefined || r.uploadLinkId === w.uploadLinkId) &&
  (w.status === undefined || r.status === w.status) &&
  (w.errorMessage === undefined || w.errorMessage.in.includes(r.errorMessage ?? "")) &&
  (w.sizeBytes === undefined || r.sizeBytes > w.sizeBytes.gt) &&
  (w.updatedAt === undefined || r.updatedAt < w.updatedAt.lt) &&
  (w.OR === undefined || w.OR.some((o) => matches(r, o)));

vi.mock("../db.js", () => ({
  prisma: {
    file: {
      findMany: async ({ where, take }: { where: Where; take: number }) =>
        [...h.rows.values()]
          .filter((r) => matches(r, where))
          .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
          .slice(0, take)
          .map((r) => ({ ...r, gallery: { tenantId: "t1" } })),
      deleteMany: async ({ where }: { where: Where }) => {
        const hit = [...h.rows.values()].filter((r) => matches(r, where));
        for (const r of hit) h.rows.delete(r.id);
        return { count: hit.length };
      },
      updateMany: async ({ where, data }: { where: Where; data: Partial<Row> }) => {
        const hit = [...h.rows.values()].filter((r) => matches(r, where));
        for (const r of hit) Object.assign(r, data);
        return { count: hit.length };
      },
    },
  },
}));
vi.mock("./storage.js", () => ({
  MULTIPART_THRESHOLD: 100,
  PRESIGN_PUT_TTL: 3600,
  isUnsupported: () => false,
  headObject: h.headObject,
  deleteObject: async (key: string) => void h.objects.delete(key),
  listMultipartUploadIds: async () => [],
  abortMultipartUploadsForKey: h.abort,
}));
vi.mock("./events.js", () => ({ publish: vi.fn() }));
vi.mock("../logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn() } }));

import {
  releaseIdleLinkUploads,
  releaseRejectedUploads,
  UPLOAD_ADDRESS_DEAD_MS,
} from "./stale-uploads.js";

const NOW = new Date("2026-12-22T12:00:00Z");
function add(id: string, ageMs: number, over: Partial<Row> = {}) {
  const r: Row = {
    id,
    galleryId: "g1",
    uploadLinkId: "l1",
    storageKey: `incoming/${id}`,
    sizeBytes: 10n,
    status: "uploading",
    errorMessage: null,
    updatedAt: new Date(NOW.getTime() - ageMs),
    ...over,
  };
  h.rows.set(id, r);
  h.objects.add(r.storageKey);
  return r;
}
const DEAD = UPLOAD_ADDRESS_DEAD_MS + 1000;
const ALIVE = UPLOAD_ADDRESS_DEAD_MS - 1000;
const rejected = { status: "failed", errorMessage: "upload_missing" };

beforeEach(() => {
  h.rows.clear();
  h.objects.clear();
  h.abort.mockReset().mockResolvedValue(0);
  h.headObject.mockReset().mockImplementation(async (key: string) =>
    h.objects.has(key) ? { sizeBytes: 10n } : null
  );
});

describe("releaseRejectedUploads", () => {
  it("removes what was stored and stops charging the file, once its address is dead", async () => {
    const r = add("a", DEAD, rejected);
    const alive = add("b", ALIVE, rejected);
    await releaseRejectedUploads(NOW);
    expect(h.objects.has(r.storageKey)).toBe(false);
    expect(r).toMatchObject({ status: "failed", sizeBytes: 0n });
    expect(h.objects.has(alive.storageKey)).toBe(true);
    expect(alive.sizeBytes).toBe(10n);
  });

  it("keeps files that failed in the worker: their original is stored", async () => {
    const r = add("a", DEAD, { status: "failed", errorMessage: "cannot decode" });
    await releaseRejectedUploads(NOW);
    expect(h.objects.has(r.storageKey)).toBe(true);
    expect(r.sizeBytes).toBe(10n);
  });

  it("keeps charging while storage cannot be cleaned", async () => {
    const r = add("a", DEAD, rejected);
    h.headObject.mockRejectedValue(new Error("down"));
    await releaseRejectedUploads(NOW);
    expect(r.sizeBytes).toBe(10n);
  });
});

describe("releaseIdleLinkUploads", () => {
  it("frees only as much as is needed, oldest first", async () => {
    add("old", DEAD + 5000);
    add("mid", DEAD + 3000, rejected);
    add("young", DEAD);
    await releaseIdleLinkUploads("l1", { files: 2, bytes: 0n }, NOW);
    expect(h.rows.has("old")).toBe(false);
    expect(h.rows.get("mid")!.sizeBytes).toBe(0n);
    expect(h.rows.has("young")).toBe(true);
    expect([...h.objects]).toEqual(["incoming/young"]);
  });

  it("goes on until enough bytes are free", async () => {
    add("a", DEAD + 3000);
    add("b", DEAD + 2000);
    add("c", DEAD);
    await releaseIdleLinkUploads("l1", { files: 0, bytes: 15n }, NOW);
    expect([...h.rows.keys()]).toEqual(["c"]);
  });

  it("does not touch uploads that may still be running, or other links", async () => {
    add("running", ALIVE);
    add("other", DEAD, { uploadLinkId: "l2" });
    await releaseIdleLinkUploads("l1", { files: 5, bytes: 0n }, NOW);
    expect(h.rows.size).toBe(2);
  });
});
