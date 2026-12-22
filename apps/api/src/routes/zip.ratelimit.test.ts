import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import { describe, expect, it, vi } from "vitest";

/**
 * The routes on which a customer starts a ZIP of selected files are rate
 * limited, and both refusals (rate limit and the cap in services/zip.ts) carry the code
 * the gallery translates (apiError.tooManyZipRequests).
 */

vi.mock("./galleries.js", () => ({
  loadVisitor: async () => ({ galleryId: "g1", accessId: "a1" }),
}));
vi.mock("../db.js", () => {
  const files = async () => [{ id: "f1", fileId: "f1" }];
  return {
    prisma: {
      gallery: {
        findUnique: async () => ({
          id: "g1",
          tenantId: "t1",
          downloadEnabled: true,
          downloadOriginalsEnabled: true,
          downloadWebEnabled: true,
          customerTagFilterEnabled: true,
        }),
      },
      galleryAccess: { findUnique: async () => ({ canDownload: true }) },
      selection: { findMany: files },
      file: { findMany: files },
    },
  };
});
const requestZipDownload = vi.hoisted(() => vi.fn());
vi.mock("../services/zip.js", async (orig) => ({
  ...(await orig<typeof import("../services/zip.js")>()),
  requestZipDownload,
}));

import { TooManyZipRequestsError } from "../services/zip.js";
import { CUSTOMER_ZIP_RATE_LIMIT, registerZipRoutes } from "./zip.js";

const ID = "11111111-1111-4111-8111-111111111111";
const WHOLE_GALLERY = "/g/s/download/zip";
const ROUTES = [
  [WHOLE_GALLERY, undefined],
  ["/g/s/download/selection", undefined],
  ["/g/s/download/picked", { fileIds: [ID] }],
  ["/g/s/download/by-tags", { tagIds: [ID] }],
] as const;

async function buildApp() {
  const app = Fastify();
  // Global settings and error mapping as in server.ts.
  await app.register(rateLimit, { max: 300, timeWindow: "1 minute", skipOnError: true });
  app.setErrorHandler((err, _req, reply) =>
    reply.status(err.statusCode ?? 500).send({ error: err.name, message: err.message })
  );
  await registerZipRoutes(app);
  await app.ready();
  return app;
}

describe.each(ROUTES)("POST %s", (url, payload) => {
  const post = (app: Awaited<ReturnType<typeof buildApp>>) =>
    app.inject({ method: "POST", url, ...(payload ? { payload } : {}) });

  if (url !== WHOLE_GALLERY) it("limits the requests of one client", async () => {
    requestZipDownload.mockReset().mockResolvedValue({ id: "z1", status: "pending" });
    const app = await buildApp();
    for (let i = 0; i < CUSTOMER_ZIP_RATE_LIMIT.max; i++) {
      expect((await post(app)).statusCode).toBe(202);
    }
    const res = await post(app);
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toBe("too_many_zip_requests");
    await app.close();
  });

  it("passes the client address on, for the cap per requester", async () => {
    requestZipDownload.mockReset().mockResolvedValue({ id: "z1", status: "pending" });
    const app = await buildApp();
    await post(app);
    expect(requestZipDownload.mock.calls[0][0]).toMatchObject({ clientIp: "127.0.0.1" });
    await app.close();
  });

  it("answers 429 when too many ZIPs are open", async () => {
    requestZipDownload.mockReset().mockRejectedValue(new TooManyZipRequestsError());
    const app = await buildApp();
    const res = await post(app);
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toBe("too_many_zip_requests");
    await app.close();
  });
});

it("lets many guests behind one address download the whole gallery", async () => {
  requestZipDownload.mockReset().mockResolvedValue({ id: "z1", status: "building" });
  const app = await buildApp();
  for (let i = 0; i < CUSTOMER_ZIP_RATE_LIMIT.max * 3; i++) {
    const res = await app.inject({ method: "POST", url: WHOLE_GALLERY });
    expect(res.statusCode).toBe(202);
  }
  await app.close();
});
