import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A webhook URL is checked when it is saved, not only when it is used: the
 * host must have public addresses only.
 */

const WEBHOOK = {
  id: "w1",
  tenantId: "t1",
  label: "Hook",
  url: "https://hooks.example.com/x",
  secret: "s",
  events: ["gallery.created"],
  active: true,
  createdAt: new Date(0),
};
const prisma = vi.hoisted(() => ({
  webhook: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
  webhookDelivery: { findMany: vi.fn() },
}));
const lookup = vi.hoisted(() => vi.fn());
vi.mock("../db.js", () => ({ prisma }));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/queue.js", () => ({ enqueue: vi.fn(), Queues: {} }));
vi.mock("node:dns/promises", () => ({ lookup }));

import { registerWebhookRoutes } from "./webhooks.js";

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireNotImpersonated", () => undefined);
  app.decorateRequest("requireOwner", (() => ({ user: { id: "u1" } })) as never);
  await registerWebhookRoutes(app);
  return app;
}

const create = async (url: string) =>
  (await buildApp()).inject({
    method: "POST",
    url: "/webhooks",
    payload: { label: "Hook", url, events: ["gallery.created"] },
  });
const change = async (payload: object) =>
  (await buildApp()).inject({ method: "PATCH", url: "/webhooks/w1", payload });

describe("webhook target check on save", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.webhook.findFirst.mockResolvedValue(WEBHOOK);
    prisma.webhook.create.mockResolvedValue(WEBHOOK);
    prisma.webhook.update.mockResolvedValue(WEBHOOK);
    lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
  });

  it("saves a public target", async () => {
    expect((await create("https://hooks.example.com/x")).statusCode).toBe(201);
    expect((await change({ url: "https://other.example.com/x" })).statusCode).toBe(200);
  });

  it("refuses to create a webhook to a non-public address", async () => {
    lookup.mockResolvedValue([{ address: "100.64.0.1", family: 4 }]);
    const res = await create("https://hooks.example.com/x");
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("webhook_url_not_allowed");
    expect(prisma.webhook.create).not.toHaveBeenCalled();
  });

  it("refuses to change the URL to a non-public address", async () => {
    const res = await change({ url: "https://[::1]/x" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("webhook_url_not_allowed");
    expect(prisma.webhook.update).not.toHaveBeenCalled();
  });

  it("does not check again while the URL stays the same", async () => {
    lookup.mockRejectedValue(new Error("ENOTFOUND"));
    expect((await change({ url: WEBHOOK.url, label: "New" })).statusCode).toBe(200);
    expect((await change({ active: false })).statusCode).toBe(200);
  });

  it("lists deliveries without the texts of older workers", async () => {
    prisma.webhookDelivery.findMany.mockResolvedValue([
      { id: "d1", httpStatus: null, errorMessage: "Network: [Errno 113] No route to host" },
    ]);
    const res = await (await buildApp()).inject({ url: "/webhooks/w1/deliveries" });
    expect(res.json().deliveries[0].errorMessage).toBe("webhook_unreachable");
  });
});
