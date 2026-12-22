import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Upload init (studio and upload links) records a clean mimeType: a declared
 * type that contradicts the detected kind or is script-capable (e.g. "x.jpg"
 * declared as text/html) is replaced by the canonical type for the
 * extension. This is bookkeeping, not protection: a presigned single PUT
 * does not sign content-type, so the client can still store any type. What
 * a browser gets never depends on it (presignGet derives the type from the
 * key; see services/storage.presign.test.ts). Only a multipart upload is
 * created with the recorded type, server-side.
 */

const fileCreate = vi.hoisted(() => vi.fn());
const fileUpdate = vi.hoisted(() => vi.fn());
const fileFindFirst = vi.hoisted(() => vi.fn());
const galleryFindFirst = vi.hoisted(() => vi.fn());
const linkFindUnique = vi.hoisted(() => vi.fn());
const presignPut = vi.hoisted(() => vi.fn());
const createMultipartUpload = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    file: {
      create: fileCreate,
      update: fileUpdate,
      findFirst: fileFindFirst,
      // resign records activity first (stale-upload sweep, #147)
      updateMany: async () => ({ count: 1 }),
      aggregate: async () => ({ _max: { sortIndex: null } }),
    },
    gallery: { findFirst: galleryFindFirst },
    uploadLink: { findUnique: linkFindUnique },
    tag: { count: async () => 0 },
  },
}));
// The limits have their own test; here the rows just get recorded.
vi.mock("../services/upload-link-limits.js", () => ({
  startLinkUploads: async (_link: string, rows: { id: string; storageKey: string }[]) => {
    for (const data of rows) {
      fileCreate({ data });
      fileUpdate({ data: { storageKey: data.storageKey.replace(data.id, "f1") } });
    }
    return "ok";
  },
}));
vi.mock("../services/feature-flags.js", () => ({ isFeatureEnabled: async () => true }));
vi.mock("../services/audit.js", () => ({ logEvent: async () => {} }));
vi.mock("../services/storage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/storage.js")>()),
  presignPut,
  createMultipartUpload,
  presignUploadPart: async () => "https://s3.example.com/part",
}));

import { registerFileRoutes } from "./files.js";
import { registerUploadLinkRoutes } from "./upload-links.js";

const GALLERY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const FILE_ID = "11111111-1111-4111-8111-111111111111";
const BIG = 200 * 1024 * 1024; // above the multipart threshold

const LINK = {
  id: "22222222-2222-4222-8222-222222222222",
  token: "tok",
  active: true,
  passwordHash: null,
  expiresAt: null,
  maxFiles: null,
  maxBytesTotal: null,
  maxFileBytes: null,
  uploadCount: 0,
  bytesUploaded: BigInt(0),
  galleryId: GALLERY,
  gallery: {
    id: GALLERY,
    tenantId: "t1",
    status: "live",
    tenant: { maxUploadMib: 1024 * 1024, uploadAllowedKinds: null, status: "active" },
  },
};

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: "t1", role: "owner" } };
  });
  await registerFileRoutes(app);
  await registerUploadLinkRoutes(app);
  await app.ready();
  return app;
}

function storedTypes() {
  return fileCreate.mock.calls.map((c) => c[0].data.mimeType);
}

const ROUTES = [
  { name: "studio", url: "/uploads/init", extra: { galleryId: GALLERY } },
  { name: "upload link", url: "/u/tok/uploads/init", extra: {} },
];

describe.each(ROUTES)("$name upload init", ({ url, extra }) => {
  beforeEach(() => {
    fileCreate.mockReset().mockResolvedValue({ id: FILE_ID });
    fileUpdate.mockReset().mockResolvedValue({});
    galleryFindFirst.mockReset().mockResolvedValue({
      id: GALLERY,
      kind: "standard",
      tenant: { maxUploadMib: 1024 * 1024, uploadAllowedKinds: null },
    });
    linkFindUnique.mockReset().mockResolvedValue(LINK);
    presignPut.mockReset().mockResolvedValue("https://s3.example.com/put");
    createMultipartUpload.mockReset().mockResolvedValue({ uploadId: "up1" });
  });

  it("normalises a .jpg declared as text/html to image/jpeg", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url,
      payload: {
        ...extra,
        files: [{ filename: "x.jpg", sizeBytes: 10, mimeType: "text/html" }],
      },
    });
    expect(res.statusCode).toBe(201);
    expect(storedTypes()).toEqual(["image/jpeg"]);
    // the type the client is told to send; it could send another one
    expect(res.json().uploads[0].headers).toEqual({ "Content-Type": "image/jpeg" });
    await app.close();
  });

  it("refuses an .svg under the default kinds, as before for the extension", async () => {
    // SVG is not a gallery format (filekind.ts lists no "svg"); it only
    // passed as an image through the declared-type fallback. It is now
    // kind "other", which the default UPLOAD_ALLOWED_KINDS do not allow.
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url,
      payload: {
        ...extra,
        files: [{ filename: "logo.svg", sizeBytes: 10, mimeType: "image/svg+xml" }],
      },
    });
    expect(res.statusCode).toBe(415);
    expect(fileCreate).not.toHaveBeenCalled();
    expect(presignPut).not.toHaveBeenCalled();
    await app.close();
  });

  it("creates a multipart upload with the recorded type, not the declared one", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url,
      payload: {
        ...extra,
        files: [{ filename: "x.png", sizeBytes: BIG, mimeType: "image/svg+xml" }],
      },
    });
    expect(res.statusCode).toBe(201);
    expect(storedTypes()).toEqual(["image/png"]);
    expect(createMultipartUpload.mock.calls[0][0].contentType).toBe("image/png");
    await app.close();
  });

  it("gives a single PUT an incoming key and a multipart upload the final one", async () => {
    const app = await buildApp();
    const init = async (sizeBytes: number) => {
      const files = [{ filename: "a.mov", sizeBytes, mimeType: "video/quicktime" }];
      const res = await app.inject({ method: "POST", url, payload: { ...extra, files } });
      return res.json().uploads[0].method;
    };
    expect(await init(100 * 1024 * 1024)).toBe("single");
    expect(presignPut.mock.calls[0][0].key).toMatch(/^incoming\/t\/t1\//);
    expect(await init(100 * 1024 * 1024 + 1)).toBe("multipart");
    expect(createMultipartUpload.mock.calls[0][0].key).toMatch(/^t\/t1\//);
    // Never a single PUT for the key of the original.
    expect(presignPut).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("keeps harmless types as declared (RAW, PSD, video)", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url,
      payload: {
        ...extra,
        files: [
          { filename: "a.nef", sizeBytes: 10, mimeType: "application/octet-stream" },
          { filename: "b.psd", sizeBytes: 10, mimeType: "image/vnd.adobe.photoshop" },
          { filename: "c.mov", sizeBytes: 10, mimeType: "video/quicktime" },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    expect(storedTypes()).toEqual([
      "application/octet-stream",
      "image/vnd.adobe.photoshop",
      "video/quicktime",
    ]);
    await app.close();
  });
});

describe.each([
  { name: "studio", url: `/uploads/${FILE_ID}/resign` },
  { name: "upload link", url: `/u/tok/uploads/${FILE_ID}/resign` },
])("$name resign", ({ url }) => {
  beforeEach(() => {
    fileFindFirst.mockReset().mockResolvedValue({
      id: FILE_ID,
      galleryId: GALLERY,
      status: "uploading",
      storageKey: "t/t1/g/g/orig/f/x.jpg",
      originalFilename: "x.jpg",
      // a row created before uploads were normalised
      mimeType: "text/html",
      sizeBytes: BigInt(10),
      uploadLinkId: LINK.id,
      gallery: { tenantId: "t1", ownerId: "u1", collaborators: [] },
    });
    fileUpdate.mockReset().mockResolvedValue({});
    linkFindUnique.mockReset().mockResolvedValue(LINK);
    presignPut.mockReset().mockResolvedValue("https://s3.example.com/put");
  });

  it("signs only parts for a multipart upload, whatever the client asks for", async () => {
    fileFindFirst.mockResolvedValue({
      id: FILE_ID,
      galleryId: GALLERY,
      status: "uploading",
      storageKey: "t/t1/g/g/orig/f/x.mov",
      originalFilename: "x.mov",
      mimeType: "video/quicktime",
      sizeBytes: BigInt(BIG),
      uploadLinkId: LINK.id,
      gallery: { tenantId: "t1", ownerId: "u1", collaborators: [] },
    });
    const app = await buildApp();
    const post = async (payload: object) => app.inject({ method: "POST", url, payload });
    for (const uploadId of [undefined, "", " ", ["u"], { a: 1 }]) {
      expect((await post({ uploadId, method: "single" })).statusCode).toBe(400);
    }
    const res = await post({ uploadId: "up1", partNumbers: [1, "abc", null, {}, 1.5, 0, 9999] });
    expect(res.json().parts.map((p: { partNumber: number }) => p.partNumber)).toEqual([1]);
    expect(presignPut).not.toHaveBeenCalled();
    await app.close();
  });

  it("cleans the recorded type of an older row", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url, payload: {} });
    expect(res.statusCode).toBe(200);
    expect(fileUpdate).toHaveBeenCalledWith({
      where: { id: FILE_ID },
      data: { mimeType: "image/jpeg" },
    });
    expect(res.json().headers).toEqual({ "Content-Type": "image/jpeg" });
    await app.close();
  });
});
