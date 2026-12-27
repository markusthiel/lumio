import Fastify from "fastify";
import sensible from "@fastify/sensible";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The gallery count of the billing section is counted live, without archived
 * galleries. BillingSubscription.galleriesCount is stale and must not be used.
 */
const prisma = vi.hoisted(() => ({
  tenant: { findUnique: vi.fn(), findMany: vi.fn() },
  gallery: { count: vi.fn() },
}));

vi.mock("../db.js", () => ({ prisma }));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/mail.js", () => ({ sendMail: vi.fn(), tmplOwnerSetup: () => ({}) }));
vi.mock("../services/storage.js", () => ({}));
vi.mock("../services/stripe-service.js", () => ({}));
vi.mock("../services/queue.js", () => ({ Queues: {} }));
vi.mock("../services/export-service.js", () => ({}));

import { registerSuperTenantRoutes } from "./super-tenants.js";

const active = { status: { not: "archived" } };
const subscription = {
  status: "trialing",
  storageBytesUsed: 0n,
  storageAddonGib: 0,
  galleriesCount: 0, // stale
  plan: { slug: "start", name: "Start", storageGib: 150, galleriesMax: 5 },
};

async function get(url: string) {
  const app = Fastify();
  await app.register(sensible);
  app.decorateRequest("requireSuperAdmin", function () {
    return { admin: { id: "sa1", email: "sa@x.de", displayName: "SA" } };
  });
  await registerSuperTenantRoutes(app);
  const res = await app.inject({ method: "GET", url });
  await app.close();
  return res;
}

describe("super admin gallery count", () => {
  beforeEach(() => vi.clearAllMocks());

  it("counts active galleries live in the tenant detail", async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: "t1", slug: "a", name: "A", status: "active", users: [],
      subscription, _count: { galleries: 3 },
    });
    prisma.gallery.count.mockResolvedValue(2);
    const res = await get("/super/tenants/t1");
    expect(res.statusCode).toBe(200);
    expect(res.json().tenant.subscription.galleriesCount).toBe(2);
    expect(res.json().tenant.galleryCount).toBe(3);
    expect(prisma.gallery.count).toHaveBeenCalledWith({ where: { tenantId: "t1", ...active } });
  });

  it("counts active galleries live in the storage list", async () => {
    prisma.tenant.findMany.mockResolvedValue([
      { id: "t1", slug: "a", name: "A", status: "active", subscription, _count: { galleries: 2 } },
    ]);
    const res = await get("/super/tenants/storage");
    expect(res.statusCode).toBe(200);
    expect(res.json().tenants[0].galleriesCount).toBe(2);
    expect(prisma.tenant.findMany.mock.calls[0]![0].select._count).toEqual({
      select: { galleries: { where: active } },
    });
  });
});
