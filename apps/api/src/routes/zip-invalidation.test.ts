import Fastify, { type FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Collection galleries (#104) show files of other galleries through links
 * and have ZIPs of their own. When a file is hidden, rejected, approved or
 * deleted in its gallery, the ZIPs of every collection that links it are
 * outdated too; the same goes for adding and removing links. The links
 * cascade with the file, so the fake below drops them on delete: a route
 * that looks for the collections afterwards finds none.
 */

const TENANT = vi.hoisted(() => "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b");
const SOURCE = "00000000-0000-4000-8000-00000000000a";
const COLLECTION = "00000000-0000-4000-8000-00000000000c";
const OTHER_COLLECTION = "00000000-0000-4000-8000-00000000000d";
const FILE = "11111111-1111-4111-8111-111111111111";
const OTHER_FILE = "22222222-2222-4222-8222-222222222222";

const state = vi.hoisted(() => ({
  links: [] as { galleryId: string; fileId: string }[],
  expired: [] as string[],
  file: {} as Record<string, unknown>,
}));

vi.mock("../db.js", () => {
  const dropLinks = (ids: string[]) => {
    state.links = state.links.filter((l) => !ids.includes(l.fileId));
  };
  const prisma: Record<string, unknown> = {
    $transaction: async (run: (tx: unknown) => unknown) => run(prisma),
    $queryRaw: async () => [],
    gallery: {
      findFirst: async () => ({
        id: state.file.asCollection ? COLLECTION : SOURCE,
        slug: "s",
        status: "archived",
        watermarkEnabled: false,
      }),
      delete: async () => {
        state.links = [];
      },
    },
    printOrder: { count: async () => 0 },
    printOrderItem: { count: async () => 0 },
    file: {
      findFirst: async () => state.file,
      // Nothing is part of a print order, see findOrderedFiles().
      findMany: async (a: { where: { printOrderItems?: unknown } }) =>
        a.where.printOrderItems ? [] : [state.file],
      update: async () => ({}),
      updateMany: async () => ({ count: 1 }),
      delete: async () => dropLinks([FILE]),
      deleteMany: async (a: { where: { id: { in: string[] } } }) => {
        dropLinks(a.where.id.in);
        return { count: a.where.id.in.length };
      },
    },
    galleryFileLink: {
      aggregate: async () => ({ _max: { sortIndex: null } }),
      createMany: async () => ({ count: 1 }),
      deleteMany: async () => ({ count: 1 }),
      findMany: async (a: {
        where: { fileId?: { in: string[] }; file?: { galleryId: string } };
      }) =>
        state.links.filter(
          (l) =>
            a.where.file?.galleryId === SOURCE ||
            a.where.fileId?.in.includes(l.fileId)
        ),
    },
    zipDownload: {
      updateMany: async (a: { where: { galleryId: string | { in: string[] } } }) => {
        const g = a.where.galleryId;
        state.expired.push(...(typeof g === "string" ? [g] : g.in));
        return { count: 1 };
      },
    },
  };
  return { prisma };
});
vi.mock("../services/storage.js", async (orig) => ({
  ...(await orig<typeof import("../services/storage.js")>()),
  deleteObject: async () => {},
}));
vi.mock("../services/audit.js", () => ({ logEvent: async () => {} }));
vi.mock("../services/events.js", () => ({ publish: () => {} }));
vi.mock("../services/webhooks.js", () => ({ publishEvent: async () => {} }));
vi.mock("../services/feature-flags.js", () => ({ isFeatureEnabled: async () => true }));
vi.mock("../services/queue.js", () => ({
  Queues: { CLEANUP: "cleanup", FILE_PROCESSING: "files" },
  enqueue: async () => "1-0",
}));

import { registerCollectionLinkRoutes } from "./collection-links.js";
import { registerFileRoutes } from "./files.js";
import { registerGalleryRoutes } from "./galleries.js";
import { registerPluginRoutes } from "./plugin.js";
import { registerUploadLinkRoutes } from "./upload-links.js";

async function call(
  register: (app: FastifyInstance) => Promise<void>,
  method: "POST" | "DELETE",
  url: string,
  payload?: object
) {
  const app = Fastify();
  const session = { user: { id: "u1", tenantId: TENANT, role: "owner" } };
  app.decorateRequest("tenantId", TENANT);
  app.decorateRequest("session", null);
  app.decorateRequest("requireAuth", () => session);
  await register(app);
  await app.ready();
  const res = await app.inject({ method, url, ...(payload ? { payload } : {}) });
  await app.close();
  expect(res.statusCode, res.body).toBeLessThan(300);
}

beforeEach(() => {
  state.expired = [];
  state.links = [
    { galleryId: COLLECTION, fileId: FILE },
    { galleryId: OTHER_COLLECTION, fileId: OTHER_FILE },
  ];
  state.file = {
    id: FILE,
    galleryId: SOURCE,
    storageKey: "k",
    originalFilename: "a.jpg",
    publicVisibility: "hidden",
    status: "ready",
    renditions: [],
    gallery: { tenantId: TENANT, ownerId: "u1", collaborators: [] },
  };
});

describe("ZIP invalidation reaches collections that link the file", () => {
  it.each([
    ["DELETE /files/:id", registerFileRoutes, "DELETE", `/files/${FILE}`, undefined],
    ["bulk delete", registerFileRoutes, "POST", "/files/bulk-action", { galleryId: SOURCE, fileIds: [FILE], action: "delete" }],
    ["bulk hide", registerFileRoutes, "POST", "/files/bulk-action", { galleryId: SOURCE, fileIds: [FILE], action: "hide" }],
    ["bulk show", registerFileRoutes, "POST", "/files/bulk-action", { galleryId: SOURCE, fileIds: [FILE], action: "show" }],
    ["approve", registerUploadLinkRoutes, "POST", `/galleries/${SOURCE}/files/${FILE}/approve`, {}],
    ["bulk approve", registerUploadLinkRoutes, "POST", `/galleries/${SOURCE}/uploads/approve-bulk`, { fileIds: [FILE] }],
    ["reject", registerUploadLinkRoutes, "POST", `/galleries/${SOURCE}/files/${FILE}/reject`, {}],
    ["bulk reject", registerUploadLinkRoutes, "POST", `/galleries/${SOURCE}/uploads/reject-bulk`, { fileIds: [FILE] }],
    ["plug-in delete", registerPluginRoutes, "DELETE", `/plugin/galleries/${SOURCE}/files/${FILE}`, undefined],
  ] as const)("%s", async (_name, register, method, url, payload) => {
    await call(register, method, url, payload);
    // Its own gallery and the collection with this file, not the others.
    expect([...new Set(state.expired)].sort()).toEqual([SOURCE, COLLECTION].sort());
  });

  it("DELETE /galleries/:id: every collection with one of its files", async () => {
    await call(registerGalleryRoutes, "DELETE", `/galleries/${SOURCE}`);
    expect(state.expired).toEqual(
      expect.arrayContaining([COLLECTION, OTHER_COLLECTION])
    );
  });

  it.each(["links", "links/remove"])("POST /galleries/:id/%s", async (path) => {
    state.file.asCollection = true;
    await call(registerCollectionLinkRoutes, "POST", `/galleries/${COLLECTION}/${path}`, {
      fileIds: [FILE],
    });
    expect(state.expired).toEqual([COLLECTION]);
  });
});
