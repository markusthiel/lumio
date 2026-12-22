import { S3Client } from "@aws-sdk/client-s3";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The address of every part carries the length of that part, so a multipart
 * upload cannot bring more bytes than the client declared. Runs through all
 * four routes that hand out part addresses, down to the signed command.
 */
const h = vi.hoisted(() => ({
  signed: [] as { PartNumber?: number; ContentLength?: number }[],
  sizeBytes: 0,
}));

vi.mock("@aws-sdk/s3-request-presigner", () => ({
  getSignedUrl: async (_client: unknown, cmd: { input: { PartNumber?: number } }) => {
    h.signed.push(cmd.input);
    return "https://s3.example/part";
  },
}));

const GALLERY = vi.hoisted(() => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
const FILE = vi.hoisted(() => "11111111-1111-4111-8111-111111111111");
const LINK_ID = vi.hoisted(() => "22222222-2222-4222-8222-222222222222");

vi.mock("../db.js", () => {
  const gallery = {
    id: GALLERY,
    tenantId: "t1",
    kind: "standard",
    status: "live",
    collaborators: [],
    tenant: { maxUploadMib: 1024 * 1024, uploadAllowedKinds: null, status: "active" },
  };
  return {
    prisma: {
      file: {
        create: async () => ({ id: FILE }),
        update: async () => ({}),
        updateMany: async () => ({ count: 1 }),
        aggregate: async () => ({ _max: { sortIndex: null } }),
        findFirst: async () => ({
          id: FILE,
          status: "uploading",
          storageKey: `t/t1/g/${GALLERY}/orig/${FILE}/a.mp4`,
          sizeBytes: BigInt(h.sizeBytes),
          mimeType: "video/mp4",
          originalFilename: "a.mp4",
          uploadLinkId: LINK_ID,
          gallery,
        }),
      },
      gallery: { findFirst: async () => gallery },
      uploadLink: {
        findUnique: async () => ({
          id: LINK_ID,
          token: "tok",
          active: true,
          passwordHash: null,
          expiresAt: null,
          maxFiles: null,
          maxBytesTotal: null,
          maxFileBytes: null,
          uploadCount: 0,
          bytesUploaded: 0n,
          galleryId: GALLERY,
          gallery,
        }),
      },
      tag: { count: async () => 0 },
    },
  };
});
vi.mock("../services/upload-link-limits.js", () => ({ startLinkUploads: async () => "ok" }));
vi.mock("../services/feature-flags.js", () => ({ isFeatureEnabled: async () => true }));
vi.mock("../services/audit.js", () => ({ logEvent: async () => {} }));

import { registerFileRoutes } from "./files.js";
import { registerUploadLinkRoutes } from "./upload-links.js";

const MIB = 1024 * 1024;

async function post(url: string, payload: object) {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: "t1", role: "owner" } };
  });
  await registerFileRoutes(app);
  await registerUploadLinkRoutes(app);
  const res = await app.inject({ method: "POST", url, payload });
  await app.close();
  return res;
}

const init = () => ({
  files: [{ filename: "a.mp4", sizeBytes: h.sizeBytes, mimeType: "video/mp4" }],
});
const ROUTES = [
  ["studio init", "/uploads/init", () => ({ ...init(), galleryId: GALLERY })],
  ["studio re-sign", `/uploads/${FILE}/resign`, () => ({ uploadId: "u1" })],
  ["link init", "/u/tok/uploads/init", init],
  ["link re-sign", `/u/tok/uploads/${FILE}/resign`, () => ({ uploadId: "u1" })],
] as const;

beforeEach(() => {
  h.signed = [];
  vi.spyOn(S3Client.prototype, "send").mockImplementation(async () => ({ UploadId: "u1" }));
});

describe.each(ROUTES)("%s", (_name, url, body) => {
  it.each([
    ["the rest in the last part", 101 * MIB + 5, 5 * MIB + 5],
    ["full parts only", 13 * 8 * MIB, 8 * MIB],
  ])("signs the length of every part: %s", async (_n, size, last) => {
    h.sizeBytes = size;
    const res = await post(url, body());
    expect(res.statusCode).toBeLessThan(300);
    const lengths = h.signed.map((s) => s.ContentLength);
    expect(lengths).toEqual([...Array(12).fill(8 * MIB), last]);
    expect(h.signed.map((s) => s.PartNumber)).toEqual(lengths.map((_l, i) => i + 1));
    expect(lengths.reduce((a, b) => a! + b!, 0)).toBe(size);
  });
});
