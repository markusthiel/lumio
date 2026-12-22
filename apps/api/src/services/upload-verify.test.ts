import { beforeEach, describe, expect, it, vi } from "vitest";

const { fileUpdate, deleteObject, publish } = vi.hoisted(() => ({
  fileUpdate: vi.fn(async () => ({ count: 1 })),
  deleteObject: vi.fn(async () => {}),
  publish: vi.fn(),
}));

vi.mock("../db.js", () => ({ prisma: { file: { updateMany: fileUpdate } } }));
vi.mock("./storage.js", () => ({ deleteObject, headObject: vi.fn() }));
vi.mock("./events.js", () => ({ publish }));

import { checkUploadedSize, rejectUpload } from "./upload-verify.js";

const KEY = "t/1/g/2/orig/3/photo.jpg";

describe("checkUploadedSize", () => {
  it("accepts an object of exactly the declared size", async () => {
    const head = async () => ({ sizeBytes: 1234n });
    expect(await checkUploadedSize(KEY, 1234n, head)).toEqual({ ok: true });
  });

  it("returns the version of an accepted object, so a later rejection can delete it", async () => {
    const head = async () => ({ sizeBytes: 1234n, versionId: "v7" });
    expect(await checkUploadedSize(KEY, 1234n, head)).toEqual({ ok: true, versionId: "v7" });
  });

  it("rejects more bytes than declared (multipart parts are not size-bound)", async () => {
    const head = async () => ({ sizeBytes: 50n * 1024n ** 3n, versionId: "v1" });
    expect(await checkUploadedSize(KEY, 10n * 1024n ** 2n, head)).toEqual({
      ok: false,
      error: "size_mismatch",
      actualBytes: 50n * 1024n ** 3n,
      versionId: "v1",
    });
  });

  it("rejects fewer bytes than declared (parts left out of the multipart)", async () => {
    const head = async () => ({ sizeBytes: 1000n });
    const res = await checkUploadedSize(KEY, 1234n, head);
    expect(res).toMatchObject({ ok: false, error: "size_mismatch", actualBytes: 1000n });
  });

  it("rejects a completion for an object that was never uploaded", async () => {
    const head = async () => null;
    expect(await checkUploadedSize(KEY, 1234n, head)).toEqual({
      ok: false,
      error: "upload_missing",
      actualBytes: null,
    });
  });

  it("lets other storage errors through, so the client can retry", async () => {
    const head = async () => {
      throw new Error("SlowDown");
    };
    await expect(checkUploadedSize(KEY, 1234n, head)).rejects.toThrow("SlowDown");
  });
});

describe("rejectUpload", () => {
  const file = { id: "f1", galleryId: "g1", storageKey: KEY, sizeBytes: 1234n };

  beforeEach(() => {
    fileUpdate.mockClear();
    deleteObject.mockClear();
    publish.mockClear();
  });

  it("marks the file failed, deletes the stored version and notifies", async () => {
    await rejectUpload(file, {
      ok: false,
      error: "size_mismatch",
      actualBytes: 9999n,
      versionId: "v1",
    });
    expect(fileUpdate).toHaveBeenCalledWith({
      where: { id: "f1", status: "uploading" },
      data: { status: "failed", errorMessage: "size_mismatch" },
    });
    expect(deleteObject).toHaveBeenCalledWith(KEY, "v1");
    expect(publish).toHaveBeenCalledWith("g1", {
      type: "file.status",
      fileId: "f1",
      status: "failed",
    });
  });

  it("has nothing to delete when no object was stored", async () => {
    await rejectUpload(file, { ok: false, error: "upload_missing", actualBytes: null });
    expect(fileUpdate).toHaveBeenCalledWith({
      where: { id: "f1", status: "uploading" },
      data: { status: "failed", errorMessage: "upload_missing" },
    });
    expect(deleteObject).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledOnce();
  });

  it("changes nothing when a parallel request has moved the file on", async () => {
    fileUpdate.mockResolvedValueOnce({ count: 0 });
    const rejected = await rejectUpload(file, {
      ok: false,
      error: "size_mismatch",
      actualBytes: 1n,
    });
    expect(rejected).toBe(false);
    expect(deleteObject).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("still notifies when deleting the object fails", async () => {
    deleteObject.mockRejectedValueOnce(new Error("AccessDenied"));
    await rejectUpload(file, { ok: false, error: "size_mismatch", actualBytes: 1n });
    expect(publish).toHaveBeenCalledOnce();
  });
});
