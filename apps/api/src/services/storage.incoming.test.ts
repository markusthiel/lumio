import { afterEach, describe, expect, it, vi } from "vitest";
import {
  S3Client,
  CopyObjectCommand,
  ListObjectVersionsCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import {
  copyObject,
  finalKeyOf,
  incomingKey,
  isIncomingKey,
  INCOMING_PREFIX,
  listStoredVersions,
  MULTIPART_THRESHOLD,
  originalKey,
  uploadKey,
} from "./storage.js";

const FINAL = originalKey({ tenantId: "t1", galleryId: "g1", fileId: "f1", filename: "a b.jpg" });

afterEach(() => {
  vi.restoreAllMocks();
});

function mockSend(answer: (cmd: unknown) => unknown) {
  const sent: unknown[] = [];
  vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: unknown) => {
    sent.push(cmd);
    return answer(cmd);
  });
  return sent;
}

describe("incoming keys", () => {
  it("map to the final key and back, under a prefix of their own", () => {
    const key = incomingKey(FINAL);
    expect(key).toBe(`incoming/${FINAL}`);
    expect(isIncomingKey(key)).toBe(true);
    expect(isIncomingKey(FINAL)).toBe(false);
    expect(finalKeyOf(key)).toBe(FINAL);
  });

  it("refuses to derive a final key from a key that is not incoming", () => {
    expect(() => finalKeyOf(FINAL)).toThrow();
  });
});

describe("uploadKey", () => {
  it("is an incoming key for every file uploaded with a single PUT", () => {
    expect(uploadKey(FINAL, 1)).toBe(incomingKey(FINAL));
    expect(uploadKey(FINAL, MULTIPART_THRESHOLD)).toBe(incomingKey(FINAL));
  });
  it("is the final key for multipart uploads: completing them ends their addresses", () => {
    expect(uploadKey(FINAL, MULTIPART_THRESHOLD + 1)).toBe(FINAL);
  });
});

describe("copyObject", () => {
  it("copies in one request, only while the source still has the checked ETag", async () => {
    const sent = mockSend(() => ({ VersionId: "v2" }));
    const res = await copyObject({
      from: incomingKey(FINAL),
      to: FINAL,
      eTag: '"abc"',
    });
    expect(sent).toHaveLength(1);
    expect((sent[0] as CopyObjectCommand).input).toEqual({
      Bucket: "test",
      Key: FINAL,
      CopySource: `test/${incomingKey(FINAL)}`,
      CopySourceIfMatch: '"abc"',
    });
    expect(res).toEqual({ versionId: "v2" });
  });

  it.each([undefined, ""])("refuses to copy without an ETag (%j): nothing would be compared", async (eTag) => {
    const sent = mockSend(() => ({}));
    await expect(copyObject({ from: incomingKey(FINAL), to: FINAL, eTag })).rejects.toThrow(/ETag/);
    expect(sent).toHaveLength(0);
  });
});

describe("listStoredVersions", () => {
  const at = new Date("2026-12-22T10:00:00Z");

  it("lists every version and delete marker across pages", async () => {
    mockSend((cmd) => {
      const input = (cmd as ListObjectVersionsCommand).input;
      expect(input.Prefix).toBe("incoming/");
      return input.KeyMarker
        ? { IsTruncated: false, DeleteMarkers: [{ Key: "incoming/b", VersionId: "d1", LastModified: at, IsLatest: true }] }
        : {
            IsTruncated: true,
            NextKeyMarker: "incoming/a",
            NextVersionIdMarker: "v1",
            Versions: [
              { Key: "incoming/a", VersionId: "v2", LastModified: at, Size: 7, IsLatest: true },
              { Key: "incoming/a", VersionId: "v1", LastModified: at, Size: 5, IsLatest: false },
            ],
          };
    });
    const pages = [];
    for await (const page of listStoredVersions(INCOMING_PREFIX)) pages.push(page);
    expect(pages.flat()).toEqual([
      { key: "incoming/a", versionId: "v2", lastModified: at, sizeBytes: 7, deleteMarker: false, superseded: false },
      { key: "incoming/a", versionId: "v1", lastModified: at, sizeBytes: 5, deleteMarker: false, superseded: true },
      { key: "incoming/b", versionId: "d1", lastModified: at, sizeBytes: 0, deleteMarker: true, superseded: false },
    ]);
  });

  it("falls back to a plain listing where versions cannot be listed", async () => {
    mockSend((cmd) => {
      if (cmd instanceof ListObjectVersionsCommand) {
        throw Object.assign(new Error("no"), { name: "NotImplemented" });
      }
      expect(cmd).toBeInstanceOf(ListObjectsV2Command);
      return { IsTruncated: false, Contents: [{ Key: "incoming/a", LastModified: at, Size: 5 }] };
    });
    const pages = [];
    for await (const page of listStoredVersions(INCOMING_PREFIX)) pages.push(page);
    expect(pages.flat()).toEqual([
      { key: "incoming/a", versionId: undefined, lastModified: at, sizeBytes: 5, deleteMarker: false, superseded: false },
    ]);
  });
});
