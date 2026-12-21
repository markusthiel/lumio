import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

/**
 * Studio appearance assets (logos, favicon, login background, e-mail logo)
 * are uploaded straight to storage under t/<tenant>/appearance/<kind>.<ext>.
 * The stored Content-Type is whatever the client sent with its PUT, so the
 * readers must pin a type from the key, and the upload check only lets bare
 * image types through (defence in depth; it is not the protection).
 */

const tenantFindUnique = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: { tenant: { findUnique: tenantFindUnique } },
}));
vi.mock("../services/audit.js", () => ({ logEvent: async () => {} }));
vi.mock("../services/queue.js", () => ({ enqueue: async () => {}, Queues: {} }));

import { registerAppearanceRoutes } from "./appearance.js";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", TENANT);
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: TENANT, role: "owner" } };
  });
  app.decorateRequest("requireOwner", function () {
    return { user: { id: "u1", tenantId: TENANT, role: "owner" } };
  });
  // As in server.ts: a failed schema.parse() is a 400.
  app.setErrorHandler((err, _req, reply) =>
    reply.status(err instanceof ZodError ? 400 : 500).send({ error: err.message })
  );
  await registerAppearanceRoutes(app);
  await app.ready();
  return app;
}

describe("GET /public/email-logo/:tenantId", () => {
  beforeEach(() => tenantFindUnique.mockReset());

  async function target(emailLogoKey: string) {
    tenantFindUnique.mockResolvedValue({ id: TENANT, emailLogoKey });
    const app = await buildApp();
    const res = await app.inject({ url: `/public/email-logo/${TENANT}` });
    await app.close();
    expect(res.statusCode).toBe(302);
    const url = new URL(String(res.headers.location));
    return {
      type: url.searchParams.get("response-content-type"),
      disposition: url.searchParams.get("response-content-disposition"),
    };
  }

  it("serves a PNG logo inline as image/png", async () => {
    expect(await target(`t/${TENANT}/appearance/emailLogo.png`)).toEqual({
      type: "image/png",
      disposition: null,
    });
  });

  it("serves an SVG logo typed as SVG but as an attachment", async () => {
    expect(await target(`t/${TENANT}/appearance/emailLogo.svg`)).toEqual({
      type: "image/svg+xml",
      disposition: "attachment",
    });
  });

  it("serves a RAW key (not yet converted) as a download", async () => {
    expect(await target(`t/${TENANT}/appearance/emailLogo.cr2`)).toEqual({
      type: "application/octet-stream",
      disposition: "attachment",
    });
  });
});

describe("POST /studio/appearance/assets", () => {
  async function presign(contentType: string, filename?: string) {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/studio/appearance/assets",
      payload: { kind: "studioLogo", contentType, sizeBytes: 1000, filename },
    });
    await app.close();
    return res;
  }

  it.each([
    ["image/png", undefined, "png"],
    ["image/svg+xml", undefined, "svg"],
    ["image/x-canon-cr2", "IMG_1.CR2", "cr2"],
    ["application/octet-stream", "a.nef", "nef"],
    ["", "a.dng", "dng"],
    ["image/jpeg", "logo.html", "jpg"],
  ])("accepts %j (file %s) and keys it .%s", async (contentType, filename, ext) => {
    const res = await presign(contentType, filename);
    expect(res.statusCode).toBe(200);
    expect(res.json().key).toBe(`t/${TENANT}/appearance/studioLogo.${ext}`);
  });

  it.each([
    "text/html",
    "image/svg+xml; charset=utf-8",
    "image/png\r\nX-Evil: 1",
    "image/<script>",
    "image/",
    "xx image/png",
  ])("refuses %j", async (contentType) => {
    const res = await presign(contentType);
    expect(res.statusCode).toBe(400);
  });
});
