import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Header assets have no row of their own. Before a new upload address is
 * handed out, objects of this gallery or page that no field names any more
 * are deleted, and what stays is counted. A file in use must never go.
 */
type Obj = {
  key: string;
  versionId?: string;
  lastModified?: Date;
  sizeBytes: number;
  superseded: boolean;
  deleteMarker: boolean;
};
type Row = Record<string, string | null>;

const h = vi.hoisted(() => ({
  config: { BILLING_ENABLED: false },
  objects: [] as Obj[],
  galleries: [] as Row[],
  pages: [] as Row[],
  /** What happened, in order. */
  log: [] as string[],
  list: vi.fn(),
  dbError: null as Error | null,
  deleteObject: vi.fn(),
  headObject: vi.fn(),
  checkStorageLimit: vi.fn(),
  issued: new Map<string, number>(),
}));

vi.mock("../config.js", () => ({ config: h.config }));
vi.mock("../logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock("./usage.js", () => ({ checkStorageLimit: h.checkStorageLimit }));
vi.mock("./queue.js", () => ({
  queueRedis: () => ({
    eval: async (_s: string, _n: number, key: string, bytes: string, max: string) => {
      const sum = (h.issued.get(key) ?? 0) + Number(bytes);
      if (sum > Number(max)) return 0;
      h.issued.set(key, sum);
      return 1;
    },
  }),
}));
vi.mock("../db.js", () => {
  const model = (rows: () => Row[]) => ({
    findMany: async ({ where }: { where: { OR: Record<string, { startsWith: string }>[] } }) => {
      h.log.push("references");
      if (h.dbError) throw h.dbError;
      return rows().filter((r) =>
        where.OR.some((c) =>
          Object.entries(c).every(([field, v]) => r[field]?.startsWith(v.startsWith))
        )
      );
    },
  });
  return {
    prisma: { gallery: model(() => h.galleries), landingPage: model(() => h.pages) },
  };
});
vi.mock("./storage.js", () => ({
  headObject: h.headObject,
  deleteObject: h.deleteObject,
  listStoredVersions: (prefix: string) => h.list(prefix),
}));

import { checkHeaderAssets, checkHeaderAssetUpload } from "./header-assets.js";

const MIB = 1024 * 1024;
const PREFIX = "t/t1/galleries/g1/assets/";
const ago = (hours: number) => new Date(Date.now() - hours * 3600_000);
const obj = (name: string, over: Partial<Obj> = {}): Obj => ({
  key: name.includes("/") ? name : PREFIX + name,
  versionId: "v1",
  lastModified: ago(48),
  sizeBytes: MIB,
  superseded: false,
  deleteMarker: false,
  ...over,
});
const presign = (bytes = 1000) => checkHeaderAssetUpload("t1", PREFIX, "hero", bytes);
const left = () => h.objects.map((o) => o.key.replace(PREFIX, ""));

beforeEach(() => {
  h.config.BILLING_ENABLED = false;
  h.objects = [];
  h.galleries = [];
  h.pages = [];
  h.log = [];
  h.dbError = null;
  h.issued.clear();
  h.list.mockReset().mockImplementation(async function* (prefix: string) {
    h.log.push("list");
    yield h.objects.filter((o) => o.key.startsWith(prefix));
  });
  h.deleteObject.mockReset().mockImplementation(async (key: string, versionId?: string) => {
    h.log.push("delete");
    h.objects = h.objects.filter((o) => o.key !== key || o.versionId !== versionId);
  });
  h.headObject.mockReset();
  h.checkStorageLimit.mockReset().mockResolvedValue({ ok: true });
});

describe("unused header assets", () => {
  it("are deleted after a day, reading the references after the listing", async () => {
    h.objects = [obj("replaced.jpg"), obj("never-used.jpg")];
    expect(await presign()).toBeNull();
    expect(left()).toEqual([]);
    expect(h.log).toEqual(["list", "references", "references", "delete", "delete"]);
  });

  it("stay for a day after the upload", async () => {
    h.objects = [obj("new.jpg", { lastModified: ago(23.9) }), obj("x.jpg", { lastModified: undefined })];
    expect(await presign()).toBeNull();
    expect(h.deleteObject).not.toHaveBeenCalled();
  });

  it.each([
    ["header image", () => h.galleries, "heroUrl"],
    ["logo", () => h.galleries, "eventLogoUrl"],
    ["slideshow music", () => h.galleries, "slideshowAudioUrl"],
    ["header image of a page", () => h.pages, "heroUrl"],
    ["logo of a page", () => h.pages, "eventLogoUrl"],
  ])("are never files in use: %s", async (_n, rows, field) => {
    h.objects = [obj("used.jpg"), obj("old.jpg")];
    // Any row counts, not only that of this gallery.
    rows().push({ id: "another", [field]: `${PREFIX}used.jpg` });
    expect(await presign()).toBeNull();
    expect(left()).toEqual(["used.jpg"]);
  });

  it("are only looked for in the own folder", async () => {
    h.objects = [obj("t/t1/galleries/g2/assets/a.jpg"), obj("t/t1/galleries/g1/other/a.jpg")];
    expect(await presign()).toBeNull();
    expect(h.list.mock.calls).toEqual([[PREFIX]]);
    expect(h.deleteObject).not.toHaveBeenCalled();
  });

  it("stay when the references or the listing cannot be read", async () => {
    h.objects = [obj("a.jpg")];
    h.dbError = new Error("db down");
    await expect(presign()).rejects.toThrow("db down");
    h.dbError = null;
    h.list.mockImplementation(async function* () {
      yield h.objects;
      throw new Error("storage down");
    });
    await expect(presign()).rejects.toThrow("storage down");
    expect(h.deleteObject).not.toHaveBeenCalled();
  });

  it("include older versions of a file in use, but not its current one", async () => {
    h.galleries = [{ heroUrl: `${PREFIX}used.jpg` }];
    h.objects = [
      obj("used.jpg", { versionId: "v2" }),
      obj("used.jpg", { versionId: "v1", superseded: true }),
    ];
    await presign();
    expect(h.deleteObject.mock.calls).toEqual([[`${PREFIX}used.jpg`, "v1"]]);
  });

  it("do not include the versions of a file in use that somebody deleted by hand", async () => {
    h.galleries = [{ heroUrl: `${PREFIX}used.jpg` }];
    h.objects = [
      obj("used.jpg", { versionId: "v2", deleteMarker: true, sizeBytes: 0 }),
      obj("used.jpg", { versionId: "v1", superseded: true }),
    ];
    await presign();
    expect(h.deleteObject).not.toHaveBeenCalled();
  });
});

describe("room for unused header assets", () => {
  const fresh = (n: number, sizeBytes: number) =>
    Array.from({ length: n }, (_, i) => obj(`${i}.jpg`, { lastModified: ago(1), sizeBytes }));

  it("ends at 100 MB per gallery or page", async () => {
    h.objects = fresh(10, 10 * MIB - 100);
    expect(await presign(1000)).toBeNull();
    const refused = await presign(1001);
    expect(refused).toMatchObject({ status: 429, body: { error: "asset_upload_limit" } });
  });

  it("does not count files in use", async () => {
    h.objects = fresh(10, 10 * MIB);
    h.galleries = [{ heroUrl: `${PREFIX}0.jpg` }];
    expect(await presign(10 * MIB)).toBeNull();
  });

  it("counts an object that could not be deleted", async () => {
    h.objects = [obj("a.jpg", { sizeBytes: 100 * MIB })];
    h.deleteObject.mockRejectedValue(new Error("SlowDown"));
    expect(await presign()).toMatchObject({ status: 429 });
  });

  it("cannot be exceeded by collecting addresses first and uploading later", async () => {
    const answers = await Promise.all(Array.from({ length: 11 }, () => presign(10 * MIB)));
    expect(answers.filter((a) => a === null)).toHaveLength(10);
    expect(answers[10]).toMatchObject({ status: 429, body: { error: "asset_upload_limit" } });
    // Another gallery has its own room.
    expect(
      await checkHeaderAssetUpload("t1", "t/t1/galleries/g2/assets/", "hero", 10 * MIB)
    ).toBeNull();
  });
});

it("the plan's storage must have room for the stored header assets, too", async () => {
  h.config.BILLING_ENABLED = true;
  h.galleries = [{ heroUrl: `${PREFIX}used.jpg` }];
  h.objects = [
    obj("used.jpg", { sizeBytes: 500 }),
    obj("new.jpg", { sizeBytes: 30, lastModified: ago(1) }),
    obj("old.jpg", { sizeBytes: 7 }),
  ];
  h.checkStorageLimit.mockResolvedValue({ ok: false, error: "storage_limit_exceeded" });
  expect(await presign(1000)).toMatchObject({ status: 402 });
  expect(h.checkStorageLimit).toHaveBeenCalledWith("t1", 1530n);
});

describe("checkHeaderAssets", () => {
  const key = `${PREFIX}a.jpg`;
  it("refuses an object that is old enough to be deleted at any moment", async () => {
    h.headObject.mockResolvedValue({ sizeBytes: 1n, lastModified: ago(23.5) });
    expect(await checkHeaderAssets([{ kind: "hero", key, current: null }])).toMatchObject({
      error: "asset_not_uploaded",
    });
    // In use already, as the header image: it may become the logo as well.
    expect(
      await checkHeaderAssets([
        { kind: "hero", current: key },
        { kind: "logo", key, current: null },
      ])
    ).toBeNull();
    h.headObject.mockResolvedValue({ sizeBytes: 1n, lastModified: ago(22) });
    expect(await checkHeaderAssets([{ kind: "hero", key, current: null }])).toBeNull();
  });
});
