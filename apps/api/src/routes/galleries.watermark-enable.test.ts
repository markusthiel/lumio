import Fastify from "fastify";
import { beforeEach, expect, it, vi } from "vitest";

/**
 * Switching the watermark on marks the files of the gallery, hidden ones
 * included: they keep their previews and can be shown again at any time, and
 * would then appear with an outdated mark.
 */

const FILES = vi.hoisted(() =>
  ["ready", "hidden", "processing", "failed"].map((status) => ({
    id: status,
    status,
    galleryId: "g1",
  }))
);
const enqueue = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("../db.js", () => ({
  prisma: {
    gallery: {
      findFirst: async () => ({
        id: "g1",
        tenantId: "t1",
        slug: "wedding",
        watermarkEnabled: false,
        status: "draft",
        downloadEnabled: false,
        downloadOriginalsEnabled: true,
        downloadWebEnabled: true,
      }),
      update: async () => ({ id: "g1" }),
    },
    file: {
      findMany: async ({
        where,
      }: {
        where: { status: string | { in: string[] } };
      }) => {
        const wanted =
          typeof where.status === "string" ? [where.status] : where.status.in;
        return FILES.filter((f) => wanted.includes(f.status));
      },
    },
  },
}));
vi.mock("../services/queue.js", () => ({
  enqueue,
  Queues: { FILE_PROCESSING: "files" },
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/webhooks.js", () => ({ publishEvent: vi.fn() }));

import { registerGalleryRoutes } from "./galleries.js";

beforeEach(() => enqueue.mockClear());

it("queues a watermark job for ready and hidden files", async () => {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: "t1", role: "owner" } };
  });
  await registerGalleryRoutes(app);
  const res = await app.inject({
    method: "PATCH",
    url: "/galleries/g1",
    payload: { watermarkEnabled: true },
  });
  await app.close();
  expect(res.statusCode, res.body).toBe(200);
  const jobs = enqueue.mock.calls as unknown as [string, { type: string; fileId: string }][];
  expect(jobs.map(([, job]) => [job.type, job.fileId])).toEqual([
    ["process_watermark", "ready"],
    ["process_watermark", "hidden"],
  ]);
});
