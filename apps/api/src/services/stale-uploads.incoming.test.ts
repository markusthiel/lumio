import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Objects under the incoming prefix that no upload needs any more: an
 * upload address works until it expires, so a client can store an object
 * again after its upload was completed, rejected or deleted.
 */
const h = vi.hoisted(() => ({
  pages: [] as { key: string; versionId?: string; lastModified?: Date; superseded?: boolean }[][],
  rows: [] as {
    id: string;
    storageKey: string;
    publicVisibility: string;
    status?: string;
  }[],
  deleteObject: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("../db.js", () => ({
  prisma: {
    file: {
      findMany: async ({
        where,
      }: {
        where: {
          storageKey: { in: string[] };
          publicVisibility: { not: string };
          status?: string;
        };
      }) =>
        h.rows.filter(
          (r) =>
            where.storageKey.in.includes(r.storageKey) &&
            r.publicVisibility !== where.publicVisibility.not &&
            (where.status === undefined || r.status === where.status)
        ),
    },
  },
}));
vi.mock("./storage.js", async (orig) => ({
  ...(await orig<typeof import("./storage.js")>()),
  listIncomingObjects: async function* () {
    yield* h.pages;
  },
  deleteObject: h.deleteObject,
}));
vi.mock("./events.js", () => ({ publish: vi.fn() }));
vi.mock("../logger.js", () => ({ logger: { warn: h.warn, info: vi.fn() } }));

import { cleanupIncomingLeftovers, UPLOAD_ADDRESS_DEAD_MS } from "./stale-uploads.js";

const NOW = new Date("2026-12-22T12:00:00Z");
const old = new Date(NOW.getTime() - UPLOAD_ADDRESS_DEAD_MS - 1000);
const key = (n: string) => `incoming/t/t1/g/g1/orig/${n}/a.jpg`;

beforeEach(() => {
  h.rows = [];
  h.pages = [];
  vi.clearAllMocks();
  h.deleteObject.mockResolvedValue(undefined);
});

describe("cleanupIncomingLeftovers", () => {
  it("deletes exactly the versions no file refers to", async () => {
    h.rows = [
      { id: "used", storageKey: key("used"), publicVisibility: "hidden" },
      { id: "done", storageKey: "t/t1/g/g1/orig/done/a.jpg", publicVisibility: "hidden" },
      { id: "no", storageKey: key("no"), publicVisibility: "rejected" },
    ];
    h.pages = [
      [
        { key: key("used"), versionId: "1", lastModified: old },
        { key: key("done"), versionId: "2", lastModified: old },
      ],
      [
        { key: key("no"), versionId: "3", lastModified: old },
        { key: key("gone"), versionId: "4", lastModified: old },
      ],
    ];
    await cleanupIncomingLeftovers(NOW);
    expect(h.deleteObject.mock.calls).toEqual([
      [key("done"), "2"],
      [key("no"), "3"],
      [key("gone"), "4"],
    ]);
  });

  it("leaves objects alone that were stored a short while ago", async () => {
    h.pages = [[{ key: key("gone"), lastModified: NOW }, { key: key("x") }]];
    await cleanupIncomingLeftovers(NOW);
    expect(h.deleteObject).not.toHaveBeenCalled();
  });

  it("goes on after a failed delete and never throws", async () => {
    h.pages = [
      [
        { key: key("a"), lastModified: old },
        { key: key("b"), lastModified: old },
      ],
    ];
    h.deleteObject.mockRejectedValueOnce(new Error("SlowDown"));
    await cleanupIncomingLeftovers(NOW);
    expect(h.deleteObject).toHaveBeenCalledTimes(2);
    expect(h.warn).toHaveBeenCalled();
  });

  it("removes older versions of an incoming object that is in use", async () => {
    h.rows = [{ id: "used", storageKey: key("used"), publicVisibility: "hidden" }];
    h.pages = [
      [
        { key: key("used"), versionId: "2", lastModified: old, superseded: false },
        { key: key("used"), versionId: "1", lastModified: old, superseded: true },
      ],
    ];
    await cleanupIncomingLeftovers(NOW);
    expect(h.deleteObject.mock.calls).toEqual([[key("used"), "1"]]);
  });

  it.each([
    ["processing", 0],
    ["ready", 1],
  ])("of a moved file that is %s: deletes %i", async (status, deleted) => {
    // While it is processing, the object is what a file whose job was never
    // queued is recognised by (resumePendingUploads).
    h.rows = [
      { id: "f1", storageKey: "t/t1/g/g1/orig/f1/a.jpg", publicVisibility: "hidden", status },
    ];
    h.pages = [[{ key: key("f1"), versionId: "1", lastModified: old }]];
    await cleanupIncomingLeftovers(NOW);
    expect(h.deleteObject).toHaveBeenCalledTimes(deleted);
  });
});
