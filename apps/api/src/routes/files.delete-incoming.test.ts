import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Deleting or rejecting a file whose original is being moved to its final
 * key: the request has read the incoming key, and the move finishes before
 * the row is gone. The original must not stay behind under the final key.
 */
const GALLERY = vi.hoisted(() => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
const FILE = vi.hoisted(() => "11111111-1111-4111-8111-111111111111");
const FINAL = vi.hoisted(() => `t/t1/g/${GALLERY}/orig/${FILE}/a.jpg`);
const IN = vi.hoisted(() => `incoming/${FINAL}`);
const THUMB = vi.hoisted(() => `t/t1/g/${GALLERY}/r/${FILE}/thumb.webp`);

const h = vi.hoisted(() => ({
  objects: new Set<string>(),
  storageKey: "",
  /** Runs right before the row is deleted or rejected. */
  beforeRowChange: () => {},
}));

vi.mock("../db.js", () => {
  const gallery = { id: GALLERY, tenantId: "t1", ownerId: "u1", collaborators: [] };
  const row = () => ({
    id: FILE,
    galleryId: GALLERY,
    originalFilename: "a.jpg",
    storageKey: h.storageKey,
    publicVisibility: "hidden",
    renditions: [{ storageKey: THUMB }],
    gallery,
  });
  const change = async () => {
    h.beforeRowChange();
    return { ...row(), count: 1 };
  };
  const prisma = {
    gallery: { findFirst: async () => gallery },
    file: {
      findFirst: async () => row(),
      // Nothing is part of a print order.
      findMany: async ({ where }: { where: object }) => ("printOrderItems" in where ? [] : [row()]),
      update: change,
      updateMany: change,
      delete: change,
      deleteMany: change,
    },
    $queryRaw: async () => [],
    $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma),
  };
  return { prisma };
});
vi.mock("../services/storage.js", async (orig) => ({
  ...(await orig<typeof import("../services/storage.js")>()),
  deleteObject: async (key: string) => void h.objects.delete(key),
}));
vi.mock("../services/feature-flags.js", () => ({ isFeatureEnabled: async () => true }));
vi.mock("../services/audit.js", () => ({ logEvent: async () => {} }));
vi.mock("../services/events.js", () => ({ publish: vi.fn() }));
vi.mock("../services/zip-cache.js", () => ({
  invalidateZipCacheForGallery: async () => {},
  // ZIPs of every gallery that shows the deleted files are dropped (#191).
  galleriesShowingFiles: async () => [],
}));

import { registerFileRoutes } from "./files.js";
import { registerPluginRoutes } from "./plugin.js";
import { registerUploadLinkRoutes } from "./upload-links.js";

async function call(method: "POST" | "DELETE", url: string, payload?: object) {
  const app = Fastify();
  const session = { user: { id: "u1", tenantId: "t1", role: "owner" } };
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("session", null);
  app.decorateRequest("requireAuth", () => session);
  await registerFileRoutes(app);
  await registerPluginRoutes(app);
  await registerUploadLinkRoutes(app);
  const res = await app.inject({ method, url, payload });
  await app.close();
  return res;
}

const ROUTES: [string, () => ReturnType<typeof call>][] = [
  ["studio delete", () => call("DELETE", `/files/${FILE}`)],
  [
    "studio bulk delete",
    () => call("POST", "/files/bulk-action", { galleryId: GALLERY, fileIds: [FILE], action: "delete" }),
  ],
  ["plug-in delete", () => call("DELETE", `/plugin/galleries/${GALLERY}/files/${FILE}`)],
  ["reject", () => call("POST", `/galleries/${GALLERY}/files/${FILE}/reject`, {})],
  [
    "bulk reject",
    () => call("POST", `/galleries/${GALLERY}/uploads/reject-bulk`, { fileIds: [FILE] }),
  ],
];

describe.each(ROUTES)("%s", (_name, run) => {
  beforeEach(() => {
    h.objects = new Set([IN, THUMB]);
    h.storageKey = IN;
    h.beforeRowChange = () => {};
  });

  it("leaves nothing behind when the original was moved meanwhile", async () => {
    h.beforeRowChange = () => {
      h.objects.delete(IN);
      h.objects.add(FINAL);
    };
    const res = await run();
    expect(res.statusCode).toBeLessThan(300);
    expect([...h.objects]).toEqual([]);
  });

  it("removes a file that is under its final key", async () => {
    h.storageKey = FINAL;
    h.objects = new Set([FINAL, THUMB]);
    const res = await run();
    expect(res.statusCode).toBeLessThan(300);
    expect([...h.objects]).toEqual([]);
  });
});
