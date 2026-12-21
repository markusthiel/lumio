import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /super/tenants/:id/cancel-self-deletion checks the status and then
 * cancels. If the deletion run wins in between, cancelDeletion reports
 * not_pending; the route must answer like its own check (409), not 200.
 */

const TENANT = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";
const m = vi.hoisted(() => ({
  tenantFindUnique: vi.fn(),
  cancelDeletion: vi.fn(),
}));

vi.mock("../db.js", () => ({
  prisma: { tenant: { findUnique: m.tenantFindUnique } },
}));
vi.mock("../services/tenant-deletion.js", () => ({
  cancelDeletion: m.cancelDeletion,
}));
vi.mock("../services/queue.js", () => ({ Queues: {}, enqueue: vi.fn() }));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/stripe-service.js", () => ({
  cancelSubscriptionImmediately: vi.fn(),
  deleteStripeCustomer: vi.fn(),
  extendTrial: vi.fn(),
}));
vi.mock("../logger.js", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => ({}) },
}));

import { registerSuperTenantRoutes } from "./super-tenants.js";

async function buildApp() {
  const app = Fastify();
  app.decorateRequest("requireSuperAdmin", function () {
    return { admin: { id: "sa1" } };
  });
  await registerSuperTenantRoutes(app);
  await app.ready();
  return app;
}

const url = `/super/tenants/${TENANT}/cancel-self-deletion`;

beforeEach(() => {
  m.tenantFindUnique.mockReset().mockResolvedValue({ id: TENANT, status: "pending_deletion" });
  m.cancelDeletion.mockReset();
});

describe("POST /super/tenants/:id/cancel-self-deletion", () => {
  it("answers 409 when the deletion run won the race", async () => {
    m.cancelDeletion.mockResolvedValue({ status: "not_pending" });
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("not_pending_deletion");
  });

  it("answers 200 when the studio was reactivated", async () => {
    m.cancelDeletion.mockResolvedValue({ status: "reactivated" });
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: "reactivated" });
  });
});
