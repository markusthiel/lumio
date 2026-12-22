import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The stale upload sweep (services/stale-uploads.ts) deletes the file row
 * before it touches storage. Its safety rests on one property of the two
 * complete routes: a complete that read "uploading" before the sweep took
 * the row must fail when it writes the row, never answer 2xx and never
 * queue processing for an object that is being removed. These tests pin
 * that property, so a later change to how complete writes the row cannot
 * silently break the sweep.
 */

const h = vi.hoisted(() => ({
  fileFindFirst: vi.fn(),
  fileUpdate: vi.fn(),
  fileUpdateMany: vi.fn(),
  linkFindUnique: vi.fn(),
  linkUpdate: vi.fn(),
  linkUpdateMany: vi.fn(),
  enqueue: vi.fn(),
  publish: vi.fn(),
}));

vi.mock("../db.js", () => ({
  prisma: {
    file: {
      findFirst: h.fileFindFirst,
      findUnique: async () => null,
      update: h.fileUpdate,
      updateMany: h.fileUpdateMany,
    },
    uploadLink: {
      findUnique: h.linkFindUnique,
      update: h.linkUpdate,
      updateMany: h.linkUpdateMany,
    },
    $transaction: async (fn: (tx: unknown) => unknown) =>
      fn({
        file: { update: h.fileUpdate, updateMany: h.fileUpdateMany },
        uploadLink: { update: h.linkUpdate, updateMany: h.linkUpdateMany },
      }),
  },
}));
vi.mock("../services/upload-verify.js", () => ({
  checkUploadedSize: vi.fn(async () => ({ ok: true })),
  rejectUpload: vi.fn(),
}));
vi.mock("../services/upload-finalize.js", () => ({
  assembleUpload: vi.fn(async () => true),
  takeOverDirectUpload: vi.fn(async (f: { storageKey: string }) => f.storageKey),
  startProcessing: h.enqueue,
}));
vi.mock("../services/events.js", () => ({ publish: h.publish }));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/zip-cache.js", () => ({ invalidateZipCacheForGallery: vi.fn() }));
vi.mock("../services/feature-flags.js", () => ({ isFeatureEnabled: async () => true }));

import { registerFileRoutes } from "./files.js";
import { registerUploadLinkRoutes } from "./upload-links.js";

const FILE_ID = "11111111-1111-4111-8111-111111111111";
const LINK_ID = "22222222-2222-4222-8222-222222222222";

/** What Prisma does for update() on a row that no longer exists. */
const rowGone = () =>
  Object.assign(new Error("Record to update not found."), { code: "P2025" });

const FILE = {
  id: FILE_ID,
  status: "uploading",
  kind: "image",
  storageKey: "t/1/g/2/orig/3/photo.jpg",
  mimeType: "image/jpeg",
  sizeBytes: 1000n,
  galleryId: "g1",
  uploadLinkId: LINK_ID,
  gallery: { id: "g1", tenantId: "t1", ownerId: "u1", collaborators: [] },
};

beforeEach(() => {
  vi.clearAllMocks();
  h.fileFindFirst.mockResolvedValue(FILE);
  // The sweep removed the row after the route read it.
  h.fileUpdate.mockRejectedValue(rowGone());
  h.fileUpdateMany.mockResolvedValue({ count: 0 });
  h.linkUpdate.mockResolvedValue({});
  h.linkUpdateMany.mockResolvedValue({ count: 1 });
  h.linkFindUnique.mockResolvedValue({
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
    bytesUploaded: 0n,
    galleryId: "g1",
    gallery: {
      id: "g1",
      tenantId: "t1",
      status: "live",
      tenant: { maxUploadMib: null, uploadAllowedKinds: null, status: "active" },
    },
  });
});

describe("complete for a file whose row the sweep has removed", () => {
  it("studio: POST /uploads/complete does not answer 2xx and queues nothing", async () => {
    const app = Fastify();
    app.decorateRequest("tenantId", "t1");
    app.decorateRequest("requireAuth", function () {
      return { user: { id: "u1", tenantId: "t1", role: "owner" } };
    });
    await registerFileRoutes(app);
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: "/uploads/complete",
      payload: { fileId: FILE_ID },
    });

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it("upload link: POST /u/:token/uploads/complete does not answer 2xx and queues nothing", async () => {
    const app = Fastify();
    app.decorateRequest("tenantId", "t1");
    await registerUploadLinkRoutes(app);
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: "/u/tok/uploads/complete",
      payload: { fileId: FILE_ID },
    });

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(h.enqueue).not.toHaveBeenCalled();
  });
});
