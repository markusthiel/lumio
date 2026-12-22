import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  loadVisitor: vi.fn(),
  zipFindFirst: vi.fn(),
}));

vi.mock("./galleries.js", () => ({ loadVisitor: m.loadVisitor }));
vi.mock("../db.js", () => ({
  prisma: {
    gallery: { findFirst: async () => ({ id: "g1", tenantId: "t1" }) },
    zipDownload: { findFirst: m.zipFindFirst },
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
