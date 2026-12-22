import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * cancelSubscriptionImmediately decides whether a studio's data may be
 * deleted: it only returns when nothing in Stripe can charge the studio any
 * more. A failure is stored on the tenant, where the super admin sees it,
 * and thrown, so the caller keeps the data and tries again.
 */

const TENANT = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";

type Sub = {
  id: string;
  status: string;
  metadata?: Record<string, string>;
  items?: { data: { price: { lookup_key: string | null } }[] };
};
const OWN = { metadata: { lumio_tenant_id: TENANT } };
const h = vi.hoisted(() => ({
  tenant: {} as Record<string, unknown>,
  subs: [] as unknown[],
  sessions: [] as { id: string; metadata?: Record<string, string> }[],
  calls: [] as string[],
  config: { STRIPE_SECRET_KEY: "test" as string | undefined },
  cancel: vi.fn(),
  list: vi.fn(),
}));

vi.mock("../config.js", () => ({ config: h.config }));
vi.mock("../logger.js", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {} },
}));
vi.mock("../db.js", () => ({
  prisma: {
    tenant: {
      findUnique: async () => ({ ...h.tenant }),
      updateMany: async ({ where, data }: { where: { status?: string }; data: object }) => {
        if (where.status && where.status !== h.tenant.status) return { count: 0 };
        Object.assign(h.tenant, data);
        return { count: 1 };
      },
    },
  },
}));
vi.mock("./stripe-client.js", () => ({
  getStripe: () => {
    if (!h.config.STRIPE_SECRET_KEY) throw new Error("Stripe is not configured.");
    return {
      subscriptions: { cancel: h.cancel, list: h.list },
      checkout: {
        sessions: {
          list: async function* () {
            yield* h.sessions;
          },
          expire: async (id: string) => {
            h.calls.push(`expire:${id}`);
          },
        },
      },
    };
  },
}));

import { cancelSubscriptionImmediately } from "./stripe-service.js";

const stripeError = (statusCode: number, message = "boom") =>
  Object.assign(new Error(message), { statusCode });

function studio(customer: string | null, sub: { id: string | null; status: string } | null) {
  h.tenant = {
    status: "pending_deletion",
    stripeCustomerId: customer,
    subscription: sub && { stripeSubscriptionId: sub.id, status: sub.status },
    stripeCancelFailedAt: null,
    stripeCancelError: null,
  };
}

beforeEach(() => {
  h.calls.length = 0;
  h.subs = [];
  h.sessions = [];
  h.config.STRIPE_SECRET_KEY = "test";
  h.cancel.mockReset().mockImplementation(async (id: string) => {
    h.calls.push(`cancel:${id}`);
    return { id, status: "canceled" };
  });
  h.list.mockReset().mockImplementation(async function* () {
    h.calls.push("list");
    yield* h.subs as Sub[];
  });
  studio("cus_1", { id: "sub_1", status: "active" });
});

describe("cancelSubscriptionImmediately", () => {
  it("closes open checkouts, then cancels every subscription that can still charge", async () => {
    h.sessions = [{ id: "cs_1", ...OWN }];
    h.subs = [
      { id: "sub_1", status: "active" },
      { id: "sub_2", status: "unpaid", ...OWN },
      {
        id: "sub_3",
        status: "incomplete",
        items: { data: [{ price: { lookup_key: "plan_solo_monthly" } }] },
      },
      { id: "sub_old", status: "canceled" },
      { id: "sub_exp", status: "incomplete_expired" },
    ];
    const r = await cancelSubscriptionImmediately(TENANT);
    expect(r).toEqual({ canceled: true, reason: "ok" });
    expect(h.calls).toEqual(["expire:cs_1", "list", "cancel:sub_1", "cancel:sub_2", "cancel:sub_3"]);
  });

  it("cancels the stored subscription even if the customer does not list it", async () => {
    await cancelSubscriptionImmediately(TENANT);
    expect(h.calls).toContain("cancel:sub_1");
  });

  it("finds a subscription Lumio never heard of", async () => {
    studio("cus_1", { id: null, status: "trialing" });
    h.subs = [{ id: "sub_9", status: "trialing", ...OWN }];
    await cancelSubscriptionImmediately(TENANT);
    expect(h.calls).toContain("cancel:sub_9");
  });

  it("leaves subscriptions and checkouts alone that Lumio did not sell to this studio", async () => {
    h.sessions = [{ id: "cs_x" }, { id: "cs_y", metadata: { lumio_tenant_id: "other" } }];
    h.subs = [
      { id: "sub_1", status: "active" },
      { id: "sub_x", status: "active", items: { data: [{ price: { lookup_key: "hosting" } }] } },
      { id: "sub_y", status: "active", metadata: { lumio_tenant_id: "other" } },
    ];
    await cancelSubscriptionImmediately(TENANT);
    expect(h.calls).toEqual(["list", "cancel:sub_1"]);
  });

  it("does not let a foreign subscription block the purge of a lapsed studio", async () => {
    studio("cus_1", { id: "sub_1", status: "canceled" });
    h.subs = [
      { id: "sub_1", status: "canceled" },
      { id: "sub_x", status: "active" },
    ];
    const r = await cancelSubscriptionImmediately(TENANT, { refuseIfPaying: true });
    expect(r.canceled).toBe(false);
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it("does not store the error when the studio was taken back meanwhile", async () => {
    h.cancel.mockImplementation(async () => {
      h.tenant.status = "active";
      throw stripeError(500);
    });
    await expect(cancelSubscriptionImmediately(TENANT)).rejects.toThrow();
    expect(h.tenant.stripeCancelFailedAt).toBeNull();
  });

  it("treats a subscription and a customer Stripe does not know as cancelled", async () => {
    h.list.mockImplementation(async function* () {
      throw Object.assign(stripeError(400), { code: "resource_missing" });
    });
    h.cancel.mockRejectedValue(stripeError(404));
    expect((await cancelSubscriptionImmediately(TENANT)).canceled).toBe(false);
    expect(h.tenant.stripeCancelFailedAt).toBeNull();
  });

  it("stores the error and throws when Stripe refuses, and clears it once it works", async () => {
    h.cancel.mockRejectedValueOnce(stripeError(500, "Stripe is down"));
    await expect(cancelSubscriptionImmediately(TENANT)).rejects.toThrow("Stripe is down");
    expect(h.tenant.stripeCancelFailedAt).toBeInstanceOf(Date);
    expect(h.tenant.stripeCancelError).toBe("Stripe is down");

    await cancelSubscriptionImmediately(TENANT);
    expect(h.tenant.stripeCancelFailedAt).toBeNull();
    expect(h.tenant.stripeCancelError).toBeNull();
  });

  it("keeps the time of the first failure", async () => {
    const first = new Date(Date.now() - 86_400_000);
    h.tenant.stripeCancelFailedAt = first;
    h.cancel.mockRejectedValueOnce(stripeError(500));
    await expect(cancelSubscriptionImmediately(TENANT)).rejects.toThrow();
    expect(h.tenant.stripeCancelFailedAt).toBe(first);
  });

  it("does not accept an answer that is not a cancellation", async () => {
    h.cancel.mockResolvedValueOnce({ id: "sub_1", status: "active" });
    await expect(cancelSubscriptionImmediately(TENANT)).rejects.toThrow("sub_1");
  });

  it.each(["active", "trialing"])(
    "never cancels a %s subscription for a purge of a lapsed studio",
    async (status) => {
      h.subs = [
        { id: "sub_1", status: "unpaid" },
        { id: "sub_2", status, ...OWN },
      ];
      await expect(
        cancelSubscriptionImmediately(TENANT, { refuseIfPaying: true })
      ).rejects.toThrow("sub_2");
      expect(h.cancel).not.toHaveBeenCalled();
      expect(h.tenant.stripeCancelFailedAt).toBeInstanceOf(Date);
    }
  );

  it("does not need Stripe for a studio that was never there", async () => {
    h.config.STRIPE_SECRET_KEY = undefined;
    studio(null, { id: null, status: "active" });
    expect((await cancelSubscriptionImmediately(TENANT)).reason).toBe("no_subscription");
    studio("cus_1", { id: "sub_1", status: "canceled" });
    expect((await cancelSubscriptionImmediately(TENANT)).reason).toBe("stripe_not_configured");
  });

  it("fails without a Stripe key while the subscription may still be running", async () => {
    h.config.STRIPE_SECRET_KEY = undefined;
    await expect(cancelSubscriptionImmediately(TENANT)).rejects.toThrow("not configured");
    expect(h.tenant.stripeCancelFailedAt).toBeInstanceOf(Date);
  });
});
