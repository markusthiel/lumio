import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Upload init stores a cleaned originalFilename (and builds the storage key
 * from it) for every upload route: studio/plug-in uploads and upload-link
 * guests. The stored name later becomes a ZIP entry name and a download
 * file name, so "../", absolute paths, control characters etc. must not
 * get into the database in the first place.
 */

const fileCreate = vi.hoisted(() => vi.fn());
const fileUpdate = vi.hoisted(() => vi.fn());
const galleryFindFirst = vi.hoisted(() => vi.fn());
const linkFindUnique = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    file: { create: fileCreate, update: fileUpdate },
    gallery: { findFirst: galleryFindFirst },
    uploadLink: { findUnique: linkFindUnique },
    tag: { count: async () => 0 },
  },
}));
vi.mock("../services/file-order.js", async (orig) => ({
  ...(await orig<typeof import("../services/file-order.js")>()),
  nextFileSortIndex: async () => 0,
}));
vi.mock("../services/storage.js", async (orig) => ({
  ...(await orig<typeof import("../services/storage.js")>()),
  presignPut: async () => "https://s3.example/put",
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
vi.mock("../services/tenant.js", () => ({ isTenantPubliclyVisible: () => true }));
vi.mock("../services/audit.js", () => ({ logEvent: async () => {} }));

import { registerFileRoutes } from "./files.js";
import { registerUploadLinkRoutes } from "./upload-links.js";

const HOSTILE = "../../..\\evil\r\n\u202e.jpg";
const CLEAN = "evil.jpg";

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

describe("upload init file names", () => {
  beforeEach(() => {
    fileCreate.mockReset().mockImplementation(async ({ data }) => ({ id: "f1", ...data }));
    fileUpdate.mockReset().mockResolvedValue({});
    galleryFindFirst.mockReset().mockResolvedValue({
      id: "g1",
      kind: "standard",
      tenant: { maxUploadMib: null, uploadAllowedKinds: null },
    });
    linkFindUnique.mockReset().mockResolvedValue({
      id: "l1",
      token: "tok",
      active: true,
      passwordHash: null,
      expiresAt: null,
      maxFiles: null,
      maxBytesTotal: null,
      maxFileBytes: null,
      uploadCount: 0,
      bytesUploaded: BigInt(0),
      galleryId: "g1",
      gallery: {
        id: "g1",
        tenantId: "t1",
        status: "live",
        tenant: { maxUploadMib: null, uploadAllowedKinds: null, status: "active" },
      },
    });
  });

  const routes = [
    {
      name: "studio / plug-in",
      url: "/uploads/init",
      payload: (filename: string) => ({
        galleryId: "11111111-1111-1111-1111-111111111111",
        files: [{ filename, sizeBytes: 10, mimeType: "image/jpeg" }],
      }),
    },
    {
      name: "upload-link guest",
      url: "/u/tok/uploads/init",
      payload: (filename: string) => ({
        files: [{ filename, sizeBytes: 10, mimeType: "image/jpeg" }],
      }),
    },
  ];

  it.each(routes)("$name: stores the cleaned name and key", async (r) => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: r.url, payload: r.payload(HOSTILE) });
    expect(res.statusCode, res.body).toBe(201);
    expect(fileCreate).toHaveBeenCalledTimes(1);
    const data = fileCreate.mock.calls[0][0].data;
    expect(data.originalFilename).toBe(CLEAN);
    expect(data.kind).toBe("image");
    const key: string = fileUpdate.mock.calls[0][0].data.storageKey;
    expect(key).toBe("incoming/t/t1/g/g1/orig/f1/evil.jpg");
    await app.close();
  });

  it.each(routes)("$name: keeps Unicode names", async (r) => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: r.url,
      payload: r.payload("Grüße aus Köln.jpg"),
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(fileCreate.mock.calls[0][0].data.originalFilename).toBe("Grüße aus Köln.jpg");
    await app.close();
  });

  it.each(routes)("$name: a name of only dots cannot become a '..' key segment", async (r) => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: r.url, payload: r.payload("..") });
    expect(res.statusCode, res.body).toBe(201);
    expect(fileCreate.mock.calls[0][0].data.originalFilename).toBe("file");
    const key: string = fileUpdate.mock.calls[0][0].data.storageKey;
    expect(key.split("/")).not.toContain("..");
    await app.close();
  });
});
