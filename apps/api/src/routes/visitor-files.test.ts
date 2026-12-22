import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A file the studio has hidden, has not approved yet, has rejected or that
 * is not processed is out of reach for visitors on every route, not only in
 * the file list: a visitor who loaded the gallery earlier still knows its id.
 *
 * The stub database answers file queries by the status and visibility the
 * route asks for, so a route that forgets one of the two serves the file.
 */
type Row = { status: string; publicVisibility: string };
type Where = {
  id?: unknown;
  status?: string;
  publicVisibility?: string;
  file?: Where;
  AND?: Where | Where[];
  OR?: unknown;
};

const state = vi.hoisted(() => ({
  row: { status: "ready", publicVisibility: "visible" } as Row,
  gallery: {} as Record<string, unknown>,
  zips: [] as unknown[],
}));

function asksFor(where: Where): boolean {
  if (where.status !== undefined && where.status !== state.row.status) return false;
  if (
    where.publicVisibility !== undefined &&
    where.publicVisibility !== state.row.publicVisibility
  ) {
    return false;
  }
  const and = where.AND ? [where.AND].flat() : [];
  return and.every(asksFor);
}

const FILE_ID = "11111111-1111-4111-8111-111111111111";
const SECTION_ID = "22222222-2222-4222-8222-222222222222";

const file = () => ({
  id: FILE_ID,
  kind: "video",
  galleryId: "g1",
  storageKey: "orig.mp4",
  originalFilename: "orig.mp4",
  mimeType: "video/mp4",
  sizeBytes: BigInt(4),
  pageCount: null,
  takenAt: null,
  sectionId: null,
  renditions: [
    { kind: "web", storageKey: "web.webp", format: "webp", page: 0 },
    { kind: "thumb", storageKey: "thumb.webp", format: "webp", page: 0 },
  ],
  gallery: { tenantId: "t1" },
});

vi.mock("../db.js", () => ({
  prisma: {
    gallery: { findUnique: async () => state.gallery },
    tenant: { findUnique: async () => ({ name: "Studio", displayName: null }) },
    file: {
      findFirst: async ({ where }: { where: Where }) => (asksFor(where) ? file() : null),
      findMany: async ({ where }: { where: Where }) => (asksFor(where) ? [file()] : []),
    },
    selection: {
      findMany: async ({ where }: { where: Where }) =>
        where.file && !asksFor(where.file) ? [] : [{ fileId: FILE_ID }],
      upsert: async () => ({ color: null, rating: null, liked: false, status: null }),
      count: async () => 0,
    },
    comment: {
      findMany: async ({ where }: { where: Where }) =>
        where.file && !asksFor(where.file) ? [] : [{ id: "c1", body: "hi" }],
      create: async () => ({ id: "c1", authorLabel: "A", body: "hi", annotation: null }),
    },
    galleryAccess: {
      findUnique: async () => ({
        galleryId: "g1",
        expiresAt: null,
        passwordHash: null,
        canDownload: true,
        canSeeOthers: true,
      }),
      findFirst: async () => ({
        canSelect: true,
        canComment: true,
        canSeeOthers: true,
        label: "A",
        finalizedAt: null,
      }),
    },
    galleryFileLink: { findMany: async () => [] },
    fileTag: { findMany: async () => [] },
    gallerySection: {
      findMany: async () => [
        { id: SECTION_ID, title: "S", description: null, coverFileId: FILE_ID, sortIndex: 0 },
      ],
    },
    downloadLog: { create: async () => ({}) },
  },
}));
vi.mock("../services/gallery-lookup.js", () => ({
  resolveGalleryBySlug: async () => state.gallery,
}));
vi.mock("../services/storage.js", () => ({
  getObjectStream: async () => ({ body: Buffer.from("x"), contentLength: 1 }),
  presignGet: async ({ key }: { key: string }) => `https://s3.example.com/${key}`,
  presignPut: async () => "https://s3.example.com/put",
  getBucket: () => "b",
  getS3Client: () => ({ send: async () => ({ Body: Buffer.from("x") }) }),
}));
vi.mock("../services/branding.js", () => ({
  isTenantBranding: async () => true,
  resolveGalleryBranding: async () => null,
  resolvePageFaviconUrl: async () => null,
}));
vi.mock("../services/zip.js", () => ({
  requestZipDownload: async (o: unknown) => {
    state.zips.push(o);
    return { id: "z1", status: "pending" };
  },
}));
vi.mock("../services/notifier.js", () => ({
  notifyNewComment: vi.fn(),
  notifySelectionFinished: vi.fn(),
  notifyZipReadyOnce: vi.fn(),
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/webhooks.js", () => ({ publishEvent: vi.fn() }));
vi.mock("../services/events.js", () => ({ publish: vi.fn() }));

import { createVisitorToken, visitorCookieName } from "../services/visitor.js";
import { registerGalleryRoutes } from "./galleries.js";
import { registerHlsRoutes } from "./hls.js";
import { registerProofingRoutes } from "./proofing.js";
import { registerZipRoutes } from "./zip.js";

async function call(method: "GET" | "POST" | "PUT", url: string, payload?: object) {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.addHook("onRequest", async (req) => {
    // A visitor with a personal link.
    (req as unknown as { cookies: Record<string, string> }).cookies = {
      [visitorCookieName("g1")]: createVisitorToken({ gid: "g1", aid: "a1", pw: true }),
    };
  });
  await registerGalleryRoutes(app);
  await registerHlsRoutes(app);
  await registerProofingRoutes(app);
  await registerZipRoutes(app);
  const res = await app.inject({ method, url, ...(payload ? { payload } : {}) });
  await app.close();
  return res;
}

const F = `/g/wedding/files/${FILE_ID}`;

/** Every visitor request that reads or returns one file by its id. */
const BY_ID: Array<[string, "GET" | "POST" | "PUT", string, object | undefined, number, number]> = [
  // name, method, url, body, status while visible, status otherwise
  ["download", "GET", `${F}/download`, undefined, 302, 404],
  ["blob", "GET", `${F}/blob`, undefined, 200, 404],
  ["HLS playlist", "GET", `${F}/hls/master.m3u8`, undefined, 200, 404],
  ["HLS segment", "GET", `${F}/hls/v0/seg_001.ts`, undefined, 200, 404],
  ["selection", "PUT", `${F}/selection`, { liked: true }, 200, 404],
  ["new comment", "POST", `${F}/comments`, { body: "hi" }, 201, 404],
  ["ZIP of picked files", "POST", "/g/wedding/download/picked", { fileIds: [FILE_ID] }, 202, 400],
  ["ZIP of the selection", "POST", "/g/wedding/download/selection", undefined, 202, 400],
  ["ZIP by tags", "POST", "/g/wedding/download/by-tags", { tagIds: [SECTION_ID] }, 202, 400],
];

const OUT_OF_REACH: Array<[string, Row]> = [
  ["hidden", { status: "hidden", publicVisibility: "visible" }],
  ["not approved yet", { status: "ready", publicVisibility: "hidden" }],
  ["rejected", { status: "ready", publicVisibility: "rejected" }],
  ["still processing", { status: "processing", publicVisibility: "visible" }],
  ["failed", { status: "failed", publicVisibility: "visible" }],
];

beforeEach(() => {
  state.row = { status: "ready", publicVisibility: "visible" };
  state.zips = [];
  state.gallery = {
    id: "g1",
    slug: "wedding",
    tenantId: "t1",
    status: "live",
    expiresAt: null,
    passwordHash: null,
    publicAccess: true,
    downloadEnabled: true,
    downloadOriginalsEnabled: true,
    downloadWebEnabled: true,
    customerTagFilterEnabled: true,
    commentsEnabled: true,
    selectionLimit: null,
    heroFileId: FILE_ID,
    tenant: { status: "active" },
  };
});

describe("visitor routes that take a file id", () => {
  it.each(BY_ID)("%s: serves a visible file", async (_n, method, url, body, ok) => {
    expect((await call(method, url, body)).statusCode).toBe(ok);
  });

  describe.each(OUT_OF_REACH)("%s file", (_name, row) => {
    it.each(BY_ID)("%s: refused", async (_n, method, url, body, _ok, refused) => {
      state.row = row;
      expect((await call(method, url, body)).statusCode).toBe(refused);
      expect(state.zips).toEqual([]);
    });
  });
});

describe("visitor responses that include files", () => {
  async function seen() {
    const list = (await call("GET", "/g/wedding/files")).json();
    const meta = (await call("GET", "/g/wedding")).json().gallery;
    const comments = (await call("GET", `${F}/comments`)).json().comments;
    return {
      list: list.files.length,
      hero: meta.header.heroImageUrl,
      cover: meta.sections[0].coverThumbUrl,
      comments: comments.length,
    };
  }

  it("contain a visible file", async () => {
    expect(await seen()).toEqual({
      list: 1,
      hero: "https://s3.example.com/web.webp",
      cover: expect.any(String),
      comments: 1,
    });
  });

  it.each(OUT_OF_REACH)("leave out a %s file", async (_name, row) => {
    state.row = row;
    expect(await seen()).toEqual({ list: 0, hero: null, cover: null, comments: 0 });
  });
});

describe("HLS caching", () => {
  it.each([
    ["master.m3u8", "private, max-age=10"],
    ["v0/seg_001.ts", "private, max-age=31536000, immutable"],
  ])("%s is kept by the visitor's browser only", async (name, header) => {
    const res = await call("GET", `${F}/hls/${name}`);
    expect(res.headers["cache-control"]).toBe(header);
  });
});
