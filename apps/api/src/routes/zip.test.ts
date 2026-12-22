import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  loadVisitor: vi.fn(),
  zipFindFirst: vi.fn(),
  accessFindUnique: vi.fn(),
}));

vi.mock("./galleries.js", () => ({ loadVisitor: m.loadVisitor }));
vi.mock("../db.js", () => ({
  prisma: {
    gallery: { findFirst: async () => ({ id: "g1", tenantId: "t1" }) },
    zipDownload: { findFirst: m.zipFindFirst },
    galleryAccess: { findUnique: m.accessFindUnique },
    downloadLog: { create: async () => ({}) },
  },
}));
vi.mock("../services/storage.js", () => ({ presignGet: async () => "https://s3/zip" }));
vi.mock("../services/notifier.js", () => ({ notifyZipReadyOnce: async () => true }));

import { registerZipRoutes } from "./zip.js";

const ZIP = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  status: "ready",
  storageKey: "t/t1/downloads/g1/all.zip",
  sizeBytes: 10n,
  fileCount: 2,
  accessId: null,
  source: "customer",
  variant: "web",
  errorMessage: null,
  expiresAt: new Date("2030-01-01"),
  partCount: 0,
  parts: [],
  gallery: { downloadEnabled: true, downloadOriginalsEnabled: true, downloadWebEnabled: true },
};

async function get(url: string) {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", () => ({
    user: { id: "u1", tenantId: "t1", role: "owner" },
  }));
  await registerZipRoutes(app);
  await app.ready();
  const res = await app.inject({ method: "GET", url });
  await app.close();
  return res;
}

beforeEach(() => {
  m.loadVisitor.mockReset().mockResolvedValue({ galleryId: "g1", accessId: null });
  m.zipFindFirst.mockReset().mockResolvedValue(ZIP);
  m.accessFindUnique.mockReset().mockResolvedValue({ canDownload: true });
});

/**
 * A ZIP that was invalidated while it was being built is never finished.
 * The clients only stop polling on "ready" and "failed", so the internal
 * status "expired" must not leave them waiting forever.
 */
describe("status of an invalidated ZIP", () => {
  it.each([
    ["customer", `/g/slug/download/zip/${ZIP.id}`],
    ["studio", `/galleries/g1/download/zip/${ZIP.id}`],
  ])("%s route reports it as failed with a reason", async (_name, url) => {
    m.zipFindFirst.mockResolvedValue({ ...ZIP, status: "expired" });
    const res = await get(url);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "failed", errorMessage: "zip_outdated" });
  });
});

/**
 * The right to download can be taken away from a share link at any time. A
 * ZIP that already exists must then no longer be handed out, whether the
 * link created it or (ZIP of the whole gallery, no accessId) someone else.
 */
describe("GET /g/:slug/download/zip/:zipId checks the link's download right", () => {
  const url = `/g/slug/download/zip/${ZIP.id}`;

  it.each([
    ["status", url],
    ["download", `${url}?download=1`],
  ])("refuses the %s once canDownload is off", async (_name, u) => {
    m.loadVisitor.mockResolvedValue({ galleryId: "g1", accessId: "a1" });
    m.accessFindUnique.mockResolvedValue({ canDownload: false });
    for (const accessId of [null, "a1"]) {
      m.zipFindFirst.mockResolvedValue({ ...ZIP, accessId });
      const res = await get(u);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "downloads_disabled" });
    }
  });

  it("still delivers to a link with the right and to visitors without a link", async () => {
    m.loadVisitor.mockResolvedValue({ galleryId: "g1", accessId: "a1" });
    expect((await get(`${url}?download=1`)).statusCode).toBe(302);
    m.loadVisitor.mockResolvedValue({ galleryId: "g1", accessId: null });
    expect((await get(`${url}?download=1`)).statusCode).toBe(302);
  });
});

/**
 * After expiresAt no new link is handed out: the cleanup job deletes the
 * objects once the links from before have run out.
 */
describe("a finished ZIP past its expiry", () => {
  const past = { ...ZIP, expiresAt: new Date(Date.now() - 1000) };
  const parts = [1, 2].map((partIndex) => ({
    partIndex, label: null, storageKey: `p${partIndex}`, sizeBytes: 1n, fileCount: 1,
  }));

  it.each([
    ["customer", `/g/slug/download/zip/${ZIP.id}`],
    ["studio", `/galleries/g1/download/zip/${ZIP.id}`],
  ])("is not delivered by the %s route", async (_name, url) => {
    for (const zip of [past, { ...past, storageKey: null, partCount: 2, parts }]) {
      m.zipFindFirst.mockResolvedValue(zip);
      for (const u of [url, `${url}?download=1&part=1`]) {
        const res = await get(u);
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ status: "failed", errorMessage: "zip_outdated" });
      }
    }
  });

  it("gets no share link", async () => {
    const url = `/galleries/g1/download/zip/${ZIP.id}/share-url`;
    expect((await get(url)).statusCode).toBe(200);
    m.zipFindFirst.mockResolvedValue(past);
    const res = await get(url);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "not_ready", status: "expired" });
  });
});
