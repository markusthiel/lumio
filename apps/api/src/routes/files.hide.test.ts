import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Bulk hide and show. "hidden" takes the place of the file's status, so:
 *  - an upload that is still running cannot be hidden (completing it needs
 *    the status "uploading"), and a failed file needs no hiding,
 *  - showing a file whose processing failed while it was hidden must not
 *    turn it into a "ready" one that customers can download.
 */
const files = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));
const publish = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    gallery: { findFirst: async () => ({ id: "g1" }) },
    file: {
      findMany: async () => files.rows.map((r) => ({ ...r })),
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: { in: string[] }; status?: string | { in: string[] } };
        data: { status: string };
      }) => {
        const wanted =
          typeof where.status === "string" ? [where.status] : where.status?.in;
        const hit = files.rows.filter(
          (r) =>
            where.id.in.includes(r.id as string) &&
            (!wanted || wanted.includes(r.status as string))
        );
        for (const r of hit) r.status = data.status;
        return { count: hit.length };
      },
    },
  },
}));
vi.mock("../services/zip-cache.js", () => ({
  galleriesShowingFiles: async (id: string) => [id],
  invalidateZipCacheForGallery: vi.fn(),
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/events.js", () => ({ publish }));

import { registerFileRoutes } from "./files.js";

const ID = "11111111-1111-4111-8111-111111111111";

async function bulk(action: "hide" | "show", row: Record<string, unknown>) {
  files.rows = [{ id: ID, errorMessage: null, renditions: [], ...row }];
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: "t1", role: "owner" } };
  });
  await registerFileRoutes(app);
  const res = await app.inject({
    method: "POST",
    url: "/files/bulk-action",
    payload: { galleryId: "g1", fileIds: [ID], action },
  });
  await app.close();
  expect(res.statusCode).toBe(200);
  return {
    affected: res.json().affected,
    status: files.rows[0]!.status,
    events: publish.mock.calls.map((c) => c[1].status),
  };
}

beforeEach(() => publish.mockReset());

describe("bulk hide", () => {
  it.each(["ready", "processing"])("hides a file that is %s", async (status) => {
    expect(await bulk("hide", { status })).toEqual({
      affected: 1,
      status: "hidden",
      events: ["hidden"],
    });
  });

  it.each(["uploading", "failed"])("leaves a file that is %s alone", async (status) => {
    expect(await bulk("hide", { status })).toEqual({ affected: 0, status, events: [] });
  });
});

describe("bulk show", () => {
  const thumb = [{ storageKey: "thumb.webp" }];

  it("makes a hidden file ready again", async () => {
    expect(await bulk("show", { status: "hidden", renditions: thumb })).toEqual({
      affected: 1,
      status: "ready",
      events: ["ready"],
    });
  });

  it("does not turn a file that failed while hidden into a ready one", async () => {
    expect(await bulk("show", { status: "hidden", errorMessage: "decode" })).toEqual({
      affected: 1,
      status: "failed",
      events: ["failed"],
    });
  });

  it("ignores an old error of a file that was processed since", async () => {
    const r = await bulk("show", {
      status: "hidden",
      errorMessage: "decode",
      renditions: thumb,
    });
    expect(r.status).toBe("ready");
  });

  it("leaves other files alone", async () => {
    expect(await bulk("show", { status: "failed" })).toEqual({
      affected: 0,
      status: "failed",
      events: [],
    });
  });
});
