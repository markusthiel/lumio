import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Super-admin tenant delete (after the archive grace period) and purge
 * (test/trial tenants) must not report success while the tenant's storage
 * prefix t/<tenantId>/ was never scheduled for removal. The cleanup job is
 * queued before the DB cascade; if that fails the request fails and
 * nothing is deleted, so the admin can simply retry.
 */

const TENANT = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";
const calls = vi.hoisted(() => [] as string[]);
const m = vi.hoisted(() => ({
  tenantFindUnique: vi.fn(),
  tenantDelete: vi.fn(),
  openRefund: vi.fn(),
  enqueue: vi.fn(),
  logEvent: vi.fn(),
  cancelSub: vi.fn(),
  deleteCustomer: vi.fn(),
}));

vi.mock("../db.js", () => ({
  prisma: { tenant: { findUnique: m.tenantFindUnique, count: m.openRefund, deleteMany: m.tenantDelete } },
}));
vi.mock("../services/queue.js", () => ({
  Queues: { CLEANUP: "lumio:jobs:cleanup" },
  enqueue: m.enqueue,
}));
vi.mock("../services/audit.js", () => ({ logEvent: m.logEvent }));
vi.mock("../services/stripe-service.js", () => ({
  cancelSubscriptionImmediately: m.cancelSub,
  deleteStripeCustomer: m.deleteCustomer,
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

const ARCHIVED = {
  id: TENANT,
  slug: "studio",
  name: "Studio",
  status: "archived",
  archivedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
  stripeCustomerId: null,
  subscription: null,
};

beforeEach(() => {
  calls.length = 0;
  for (const fn of Object.values(m)) fn.mockReset();
  m.tenantFindUnique.mockResolvedValue(ARCHIVED);
  m.tenantDelete.mockImplementation(async () => {
    calls.push("cascade");
    return { count: 1 };
  });
  m.openRefund.mockResolvedValue(0);
  m.enqueue.mockImplementation(async (_q: string, job: { type: string; tenantId: string }) => {
    calls.push(`${job.type}:${job.tenantId}`);
    return "1-0";
  });
  m.logEvent.mockResolvedValue(undefined);
  m.cancelSub.mockImplementation(async () => {
    calls.push("stripe");
    return { canceled: true };
  });
  m.deleteCustomer.mockResolvedValue({ deleted: true });
});

const routes = [
  { name: "DELETE /super/tenants/:id", method: "DELETE" as const, url: `/super/tenants/${TENANT}` },
  { name: "POST /super/tenants/:id/purge", method: "POST" as const, url: `/super/tenants/${TENANT}/purge` },
];

for (const r of routes) {
  describe(r.name, () => {
    it("queues cleanup_tenant before the cascade", async () => {
      const app = await buildApp();
      const res = await app.inject({ method: r.method, url: r.url, payload: { confirmSlug: "studio" } });
      expect(res.statusCode).toBeLessThan(300);
      const first = calls.indexOf(`cleanup_tenant:${TENANT}`);
      expect(first).toBeGreaterThanOrEqual(0);
      expect(first).toBeLessThan(calls.indexOf("cascade"));
      await app.close();
    });

    it("fails with 503 and deletes nothing when queueing fails", async () => {
      m.enqueue.mockRejectedValue(new Error("redis down"));
      const app = await buildApp();
      const res = await app.inject({ method: r.method, url: r.url, payload: { confirmSlug: "studio" } });
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toBe("storage_cleanup_unavailable");
      expect(m.tenantDelete).not.toHaveBeenCalled();
      expect(m.cancelSub).not.toHaveBeenCalled();
      expect(m.logEvent).not.toHaveBeenCalled();
      await app.close();
    });

    it("deletes nothing while the Stripe subscription cannot be cancelled", async () => {
      m.cancelSub.mockRejectedValue(new Error("Stripe is down"));
      const app = await buildApp();
      const res = await app.inject({ method: r.method, url: r.url, payload: { confirmSlug: "studio" } });
      expect(res.statusCode).toBe(502);
      expect(res.json().error).toBe("stripe_cancel_failed");
      expect(m.tenantDelete).not.toHaveBeenCalled();
      expect(m.deleteCustomer).not.toHaveBeenCalled();
      expect(m.logEvent).not.toHaveBeenCalled();
      await app.close();
    });

    it("fails with 503 instead of hanging when Redis never answers", async () => {
      const app = await buildApp();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      m.enqueue.mockReturnValue(new Promise(() => {}));
      const pending = app.inject({ method: r.method, url: r.url, payload: { confirmSlug: "studio" } });
      // Body parsing runs on real ticks; start the clock once enqueue hangs.
      for (let i = 0; i < 100 && m.enqueue.mock.calls.length === 0; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      await vi.advanceTimersByTimeAsync(10_000);
      const res = await pending;
      expect(res.statusCode).toBe(503);
      expect(m.tenantDelete).not.toHaveBeenCalled();
      await app.close();
    });
  });
}

for (const r of routes) {
  it.each(["before", "at"])(`${r.url} keeps the studio if a refund starts just %s the delete`, async (when) => {
    if (when === "before") m.openRefund.mockResolvedValue(1);
    else m.tenantDelete.mockResolvedValue({ count: 0 });
    m.tenantFindUnique.mockResolvedValue({ ...ARCHIVED, stripeCustomerId: "cus_1" });
    const app = await buildApp();
    const res = await app.inject({ method: r.method, url: r.url, payload: { confirmSlug: "studio" } });
    await app.close();
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("deletion_refund_pending");
    expect(calls).not.toContain("cascade");
    expect(m.deleteCustomer).not.toHaveBeenCalled();
    if (when === "before") expect(m.logEvent).not.toHaveBeenCalled();
    else expect(m.tenantDelete.mock.calls[0][0].where).toMatchObject({
      id: TENANT, OR: [{ deletionRefundState: null }, { deletionRefundState: { not: "pending" } }],
    });
  });
}

for (const r of routes) {
  it(`${r.url} waits while the owner is still owed a refund`, async () => {
    m.tenantFindUnique.mockResolvedValue({ ...ARCHIVED, deletionRefundState: "pending" });
    const app = await buildApp();
    const res = await app.inject({ method: r.method, url: r.url, payload: { confirmSlug: "studio" } });
    await app.close();
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("deletion_refund_pending");
    expect(calls).toEqual([]);
  });
}

afterEach(() => {
  vi.useRealTimers();
});
