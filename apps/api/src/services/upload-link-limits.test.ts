import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * maxFiles / maxBytesTotal at /uploads/init. Real parallelism is the job of
 * the row lock in Postgres; here the database is a small fake that shows
 * what is counted and that it is counted under the lock.
 */
type Row = { status: string; sizeBytes: bigint };

const h = vi.hoisted(() => ({
  link: null as null | {
    maxFiles: number | null;
    maxBytesTotal: bigint | null;
    uploadCount: number;
    bytesUploaded: bigint;
  },
  open: [] as { status: string; sizeBytes: bigint }[],
  created: [] as { id: string }[],
  order: [] as string[],
  release: vi.fn(),
  aggregateWhere: null as unknown,
}));

const tx = {
  $queryRaw: async (strings: TemplateStringsArray) => {
    expect(strings.join("?")).toMatch(/FOR UPDATE/);
    h.order.push("lock");
    return h.link ? [h.link] : [];
  },
  file: {
    aggregate: async ({ where }: { where: unknown }) => {
      h.order.push("count");
      h.aggregateWhere = where;
      return {
        _count: { _all: h.open.length },
        _sum: { sizeBytes: h.open.reduce((s, r) => s + r.sizeBytes, 0n) },
      };
    },
    createMany: async ({ data }: { data: { id: string }[] }) => {
      h.order.push("create");
      h.created.push(...data);
      return { count: data.length };
    },
  },
};
vi.mock("../db.js", () => ({
  prisma: { $transaction: async (fn: (t: unknown) => unknown) => fn(tx) },
}));
vi.mock("./stale-uploads.js", () => ({ releaseIdleLinkUploads: h.release }));

import { startLinkUploads } from "./upload-link-limits.js";

const files = (n: number, size = 10n) =>
  Array.from({ length: n }, (_, i) => ({ id: `n${i}`, sizeBytes: size })) as never;
const open = (n: number, size = 10n): Row[] =>
  Array.from({ length: n }, () => ({ status: "uploading", sizeBytes: size }));

beforeEach(() => {
  h.link = { maxFiles: 10, maxBytesTotal: null, uploadCount: 0, bytesUploaded: 0n };
  h.open = [];
  h.created = [];
  h.order = [];
  h.release.mockReset().mockResolvedValue(undefined);
});

describe("startLinkUploads", () => {
  it("creates the rows under the lock while there is room", async () => {
    h.link!.uploadCount = 4;
    h.open = open(3);
    expect(await startLinkUploads("l1", files(3))).toBe("ok");
    expect(h.order).toEqual(["lock", "count", "create"]);
    expect(h.release).not.toHaveBeenCalled();
  });

  it("counts open and rejected uploads that still take up room", async () => {
    await startLinkUploads("l1", files(1));
    expect(h.aggregateWhere).toEqual({
      uploadLinkId: "l1",
      OR: [
        { status: "uploading" },
        {
          status: "failed",
          errorMessage: {
            in: [
              "upload_missing",
              "size_mismatch",
              "link_file_limit_reached",
              "link_size_limit_reached",
              "multipart_complete_failed",
            ],
          },
          sizeBytes: { gt: 0n },
        },
      ],
    });
  });

  it("refuses what does not fit beside open uploads, after trying to free idle ones", async () => {
    h.link!.uploadCount = 4;
    h.open = open(5);
    expect(await startLinkUploads("l1", files(3))).toBe("link_file_limit_reached");
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledWith("l1", { files: 2, bytes: 0n });
    expect(h.created).toHaveLength(0);
  });

  it("takes the files once idle uploads were freed", async () => {
    h.open = open(10);
    h.release.mockImplementation(async () => {
      h.open = [];
    });
    expect(await startLinkUploads("l1", files(2))).toBe("ok");
    expect(h.created).toHaveLength(2);
  });

  it("applies the same to the total size", async () => {
    h.link = { maxFiles: null, maxBytesTotal: 100n, uploadCount: 9, bytesUploaded: 50n };
    h.open = open(3);
    expect(await startLinkUploads("l1", files(2))).toBe("ok");
    h.open = open(5);
    expect(await startLinkUploads("l1", files(1))).toBe("link_size_limit_reached");
    expect(h.release).toHaveBeenCalledWith("l1", { files: 0, bytes: 10n });
  });

  it("does not look for idle uploads when completed files alone fill the link", async () => {
    h.link!.uploadCount = 10;
    expect(await startLinkUploads("l1", files(1))).toBe("link_file_limit_reached");
    expect(h.release).not.toHaveBeenCalled();
  });

  it("reports a link that was deleted meanwhile", async () => {
    h.link = null;
    expect(await startLinkUploads("l1", files(1))).toBe("link_gone");
    expect(h.created).toHaveLength(0);
  });
});
