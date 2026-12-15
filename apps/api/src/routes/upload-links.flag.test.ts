import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Upload links behind the upload_links feature flag (#84).
 *
 * Switched off for a studio, a link answers exactly like an unknown one
 * (nobody can tell whether it existed), and the studio can no longer list,
 * create or change links. Deleting a link keeps working.
 */

const flagOn = vi.hoisted(() => ({ value: true }));
const linkFindUnique = vi.hoisted(() => vi.fn());
const linkFindMany = vi.hoisted(() => vi.fn());
const linkDeleteMany = vi.hoisted(() => vi.fn());
const linkFindFirst = vi.hoisted(() => vi.fn());
const galleryFindFirst = vi.hoisted(() => vi.fn());
const galleryFindUnique = vi.hoisted(() => vi.fn());

vi.mock("../services/feature-flags.js", () => ({
  isFeatureEnabled: async (_tenantId: string, key: string) =>
    key === "upload_links" ? flagOn.value : true,
}));

vi.mock("../db.js", () => ({
  prisma: {
    uploadLink: {
      findUnique: linkFindUnique,
      findMany: linkFindMany,
      findFirst: linkFindFirst,
      deleteMany: linkDeleteMany,
      delete: linkDeleteMany,
    },
    gallery: { findFirst: galleryFindFirst, findUnique: galleryFindUnique },
  },
}));

vi.mock("../services/audit.js", () => ({ logEvent: async () => {} }));

import { registerUploadLinkRoutes } from "./upload-links.js";

const LINK = {
  id: "11111111-1111-1111-1111-111111111111",
  token: "tok",
  label: "Hochzeit",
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

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: "t1", role: "owner" } };
  });
  await registerUploadLinkRoutes(app);
  await app.ready();
  return app;
}

describe("upload_links feature flag", () => {
  beforeEach(() => {
    flagOn.value = true;
    linkFindUnique.mockReset().mockResolvedValue(LINK);
    linkFindMany.mockReset().mockResolvedValue([]);
    linkFindFirst.mockReset().mockResolvedValue({ id: LINK.id, galleryId: "g1" });
    linkDeleteMany.mockReset().mockResolvedValue({ count: 1 });
    galleryFindFirst.mockReset().mockResolvedValue({ id: "g1", tenantId: "t1" });
    galleryFindUnique.mockReset().mockResolvedValue({ title: "Hochzeit", slug: "hochzeit" });
  });

  it("serves an upload link while the flag is on", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/u/tok" });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it("answers like an unknown link while the flag is off", async () => {
    const app = await buildApp();
    flagOn.value = false;
    const off = await app.inject({ method: "GET", url: "/u/tok" });
    linkFindUnique.mockResolvedValue(null);
    const unknown = await app.inject({ method: "GET", url: "/u/other" });
    expect(off.statusCode).toBe(404);
    expect(off.json()).toEqual(unknown.json());

    for (const url of ["/u/tok/unlock", "/u/tok/uploads/init", "/u/tok/uploads/complete"]) {
      linkFindUnique.mockResolvedValue(LINK);
      const r = await app.inject({ method: "POST", url, payload: {} });
      expect(r.statusCode, url).toBe(404);
    }
    await app.close();
  });

  it("refuses to list, create or change links in the studio while off", async () => {
    const app = await buildApp();
    expect((await app.inject({ method: "GET", url: "/galleries/g1/upload-links" })).statusCode).toBe(200);
    flagOn.value = false;
    expect((await app.inject({ method: "GET", url: "/galleries/g1/upload-links" })).statusCode).toBe(404);
    expect(
      (await app.inject({ method: "POST", url: "/galleries/g1/upload-links", payload: { label: "x" } }))
        .statusCode
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/galleries/g1/upload-links/${LINK.id}`,
          payload: { active: false },
        })
      ).statusCode
    ).toBe(404);
    await app.close();
  });
});
