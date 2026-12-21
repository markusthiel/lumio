import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /u/:token/uploads/:fileId/resign records activity on the row, like
 * the studio resign route, so the stale upload sweep
 * (services/stale-uploads.ts) measures idleness from the last resign, and a
 * row the sweep has removed gets no fresh upload URL.
 */

const linkFindUnique = vi.hoisted(() => vi.fn());
const fileFindFirst = vi.hoisted(() => vi.fn());
const fileUpdateMany = vi.hoisted(() => vi.fn());

vi.mock("../services/feature-flags.js", () => ({ isFeatureEnabled: async () => true }));
vi.mock("../db.js", () => ({
  prisma: {
    uploadLink: { findUnique: linkFindUnique },
    file: { findFirst: fileFindFirst, updateMany: fileUpdateMany },
  },
}));
vi.mock("../services/audit.js", () => ({ logEvent: async () => {} }));
vi.mock("../services/storage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/storage.js")>()),
  presignPut: vi.fn(async () => "https://s3/put"),
  presignUploadPart: vi.fn(async () => "https://s3/part"),
}));

import { registerUploadLinkRoutes } from "./upload-links.js";

const LINK_ID = "11111111-1111-1111-1111-111111111111";
const FILE_ID = "22222222-2222-4222-8222-222222222222";
const LINK = {
  id: LINK_ID,
  token: "tok",
  label: "Wedding",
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
};

async function resign() {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  await registerUploadLinkRoutes(app);
  await app.ready();
  return app.inject({ method: "POST", url: `/u/tok/uploads/${FILE_ID}/resign`, payload: {} });
}

beforeEach(() => {
  vi.clearAllMocks();
  linkFindUnique.mockResolvedValue(LINK);
  fileFindFirst.mockResolvedValue({
    id: FILE_ID,
    status: "uploading",
    storageKey: "t/1/g/2/orig/3/photo.jpg",
    originalFilename: "photo.jpg",
    mimeType: "image/jpeg",
    sizeBytes: 1000n,
    uploadLinkId: LINK_ID,
  });
  fileUpdateMany.mockResolvedValue({ count: 1 });
});

describe("POST /u/:token/uploads/:fileId/resign", () => {
  it("records activity on the row while it is still uploading", async () => {
    const before = Date.now();
    const res = await resign();

    expect(res.statusCode).toBe(200);
    expect(res.json().uploadUrl).toBe("https://s3/put");
    expect(fileUpdateMany).toHaveBeenCalledTimes(1);
    const args = fileUpdateMany.mock.calls[0][0];
    expect(args.where).toEqual({ id: FILE_ID, uploadLinkId: LINK_ID, status: "uploading" });
    expect(args.data.updatedAt.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("hands out no URLs when the row was removed or moved on in the meantime", async () => {
    fileUpdateMany.mockResolvedValue({ count: 0 });
    const res = await resign();

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "not_uploadable" });
    expect(res.body).not.toContain("https://s3/");
  });
});
