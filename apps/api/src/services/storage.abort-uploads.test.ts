import { afterEach, describe, expect, it, vi } from "vitest";
import {
  S3Client,
  AbortMultipartUploadCommand,
  ListMultipartUploadsCommand,
} from "@aws-sdk/client-s3";
import { abortMultipartUploadsForKey, listMultipartUploadIds } from "./storage.js";

const KEY = "t/1/g/2/orig/3/photo.jpg";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("abortMultipartUploadsForKey", () => {
  it("aborts every open multipart upload of exactly that key", async () => {
    const sent: unknown[] = [];
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: unknown) => {
      sent.push(cmd);
      if (cmd instanceof ListMultipartUploadsCommand) {
        expect(cmd.input).toMatchObject({ Bucket: "test", Prefix: KEY });
        return {
          IsTruncated: false,
          Uploads: [
            { Key: KEY, UploadId: "u1" },
            // Same prefix, different file: must not be touched.
            { Key: `${KEY}.extra`, UploadId: "u2" },
            { Key: KEY, UploadId: "u3" },
          ],
        };
      }
      return {};
    });

    expect(await abortMultipartUploadsForKey(KEY)).toBe(2);

    const aborts = sent.filter((c) => c instanceof AbortMultipartUploadCommand) as AbortMultipartUploadCommand[];
    expect(aborts.map((c) => c.input)).toEqual([
      { Bucket: "test", Key: KEY, UploadId: "u1" },
      { Bucket: "test", Key: KEY, UploadId: "u3" },
    ]);
  });

  it("follows the listing across pages", async () => {
    const lists: ListMultipartUploadsCommand[] = [];
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof ListMultipartUploadsCommand) {
        lists.push(cmd);
        return lists.length === 1
          ? {
              IsTruncated: true,
              NextKeyMarker: KEY,
              NextUploadIdMarker: "u1",
              Uploads: [{ Key: KEY, UploadId: "u1" }],
            }
          : { IsTruncated: false, Uploads: [{ Key: KEY, UploadId: "u2" }] };
      }
      return {};
    });

    expect(await abortMultipartUploadsForKey(KEY)).toBe(2);
    expect(lists[1].input).toMatchObject({ KeyMarker: KEY, UploadIdMarker: "u1" });
  });

  it("returns 0 when there is nothing to abort", async () => {
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async () => ({ IsTruncated: false }));
    expect(await abortMultipartUploadsForKey(KEY)).toBe(0);
  });

  it("lets storage errors through so the caller can retry", async () => {
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async () => {
      throw new Error("SlowDown");
    });
    await expect(abortMultipartUploadsForKey(KEY)).rejects.toThrow("SlowDown");
  });

  it("stops when a truncated page brings no next marker", async () => {
    let lists = 0;
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof ListMultipartUploadsCommand) {
        lists++;
        return { IsTruncated: true, Uploads: [{ Key: KEY, UploadId: "u1" }] };
      }
      return {};
    });

    expect(await abortMultipartUploadsForKey(KEY)).toBe(1);
    expect(lists).toBe(1);
  });

  it("stops when a truncated page repeats the markers it was asked with", async () => {
    let lists = 0;
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof ListMultipartUploadsCommand) {
        lists++;
        return {
          IsTruncated: true,
          NextKeyMarker: KEY,
          NextUploadIdMarker: "u1",
          Uploads: lists === 1 ? [{ Key: KEY, UploadId: "u1" }] : [],
        };
      }
      return {};
    });

    expect(await abortMultipartUploadsForKey(KEY)).toBe(1);
    expect(lists).toBe(2);
  });

  it("counts an upload that is already gone (NoSuchUpload) as aborted", async () => {
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof ListMultipartUploadsCommand) {
        return {
          IsTruncated: false,
          Uploads: [
            { Key: KEY, UploadId: "u1" },
            { Key: KEY, UploadId: "u2" },
          ],
        };
      }
      if (cmd instanceof AbortMultipartUploadCommand && cmd.input.UploadId === "u1") {
        throw Object.assign(new Error("gone"), {
          name: "NoSuchUpload",
          $metadata: { httpStatusCode: 404 },
        });
      }
      return {};
    });

    expect(await abortMultipartUploadsForKey(KEY)).toBe(2);
  });
});

describe("listMultipartUploadIds", () => {
  it("lists the open upload ids of exactly that key, without aborting anything", async () => {
    const sent: unknown[] = [];
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (cmd: unknown) => {
      sent.push(cmd);
      return {
        IsTruncated: false,
        Uploads: [
          { Key: KEY, UploadId: "u1" },
          { Key: `${KEY}.extra`, UploadId: "u2" },
        ],
      };
    });

    expect(await listMultipartUploadIds(KEY)).toEqual(["u1"]);
    expect(sent.every((c) => c instanceof ListMultipartUploadsCommand)).toBe(true);
  });

  it("lets listing errors through", async () => {
    vi.spyOn(S3Client.prototype, "send").mockImplementation(async () => {
      throw Object.assign(new Error("nope"), { name: "NotImplemented" });
    });
    await expect(listMultipartUploadIds(KEY)).rejects.toThrow("nope");
  });
});
