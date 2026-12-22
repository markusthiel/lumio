import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Suspend and unsuspend by a super admin. A studio that billing suspended
 * and a super admin takes back must not be suspended again on the next
 * billing run, so its read-only clock restarts before it becomes active.
 */

const TENANT = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";
const m = vi.hoisted(() => ({
  calls: [] as unknown[],
  tenantFindUnique: vi.fn(),
}));

vi.mock("../db.js", () => ({
  prisma: {
    tenant: {
      findUnique: m.tenantFindUnique,
      update: async ({ data }: { data: unknown }) => {
        m.calls.push(data);
        return {};
      },
    },
  },
}));
vi.mock("../services/billing-archive.js", () => ({
  liftBillingRestrictions: vi.fn(),
  restartReadOnlyPhase: async () => void m.calls.push("restart"),
}));
vi.mock("../services/tenant-deletion.js", () => ({ cancelDeletion: vi.fn() }));
vi.mock("../services/queue.js", () => ({ Queues: {}, enqueue: vi.fn() }));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/stripe-service.js", () => ({}));
vi.mock("../logger.js", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => ({}) },
}));

import { registerSuperTenantRoutes } from "./super-tenants.js";

const RESET = {
  billingSuspendedAt: null,
  billingPurgeAt: null,
  billingPurgeNoticeMailedAt: null,
  billingPurgeFinalMailedAt: null,
  billingPurgeMailedTo: [],
};

const app = Fastify();
app.decorateRequest("requireSuperAdmin", function () {
  return { admin: { id: "sa1" } };
});
await registerSuperTenantRoutes(app);

async function post(action: string) {
  const res = await app.inject({ method: "POST", url: `/super/tenants/${TENANT}/${action}` });
  expect(res.statusCode).toBe(200);
}

beforeEach(() => {
  m.calls.length = 0;
  m.tenantFindUnique.mockResolvedValue({ id: TENANT, status: "suspended" });
});

describe("suspend", () => {
  it("counts as a suspension by hand, also for a studio billing had suspended", async () => {
    await post("suspend");
    expect(m.calls).toEqual([{ status: "suspended", ...RESET }]);
  });
});

describe("unsuspend", () => {
  it("restarts the read-only clock first", async () => {
    await post("unsuspend");
    expect(m.calls).toEqual(["restart", { status: "active", ...RESET }]);
  });
});
