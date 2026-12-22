import Fastify from "fastify";
import { beforeEach, expect, it, vi } from "vitest";

/**
 * A new subscription puts the galleries back online that billing archived
 * (Gallery.billingArchivedAt). As soon as the studio sets the status itself,
 * that mark is gone, so a gallery it archives later is never republished.
 */

const G = "11111111-2222-4333-8444-555555555555";
const m = vi.hoisted(() => ({ update: vi.fn() }));

vi.mock("../db.js", () => ({
  prisma: {
    gallery: {
      findFirst: async () => ({
        id: "11111111-2222-4333-8444-555555555555",
        tenantId: "t1",
        slug: "wedding",
        status: "live",
        downloadEnabled: true,
        downloadOriginalsEnabled: true,
        downloadWebEnabled: true,
      }),
      update: m.update,
    },
  },
}));
vi.mock("../services/queue.js", () => ({ enqueue: vi.fn(), Queues: {} }));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/webhooks.js", () => ({ publishEvent: vi.fn() }));

import { registerGalleryRoutes } from "./galleries.js";
import { registerPluginRoutes } from "./plugin.js";

const app = Fastify();
app.decorateRequest("tenantId", "t1");
app.decorateRequest("requireAuth", function () {
  return { user: { id: "u1", tenantId: "t1", role: "owner" } };
});
await registerGalleryRoutes(app);
await registerPluginRoutes(app);

beforeEach(() => {
  m.update.mockReset().mockResolvedValue({ id: G, slug: "wedding", _count: { files: 0 } });
});

it.each([`/galleries/${G}`, `/plugin/galleries/${G}`])("PATCH %s", async (url) => {
  await app.inject({ method: "PATCH", url, payload: { status: "archived" } });
  expect(m.update.mock.calls[0][0].data).toMatchObject({
    status: "archived",
    billingArchivedAt: null,
  });
  await app.inject({ method: "PATCH", url, payload: { title: "New" } });
  expect(m.update.mock.calls[1][0].data).not.toHaveProperty("billingArchivedAt");
});
