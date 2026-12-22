import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Refund of an early deletion against a real Postgres and a fake Stripe:
 * whether the owner gets the money or the studio is decided by conditions
 * and locks in the database, and money that is owed must not get lost.
 *
 * Needs LUMIO_TEST_MIGRATED_DATABASE_URL, migrated with
 * `npx prisma migrate deploy`; skipped without it.
 */
const URL = vi.hoisted(() => {
  const url = process.env.LUMIO_TEST_MIGRATED_DATABASE_URL;
  if (url) process.env.DATABASE_URL = url;
  process.env.BILLING_ENABLED = "true";
  return url;
});
type Row = Record<string, unknown> & { id: string };
const h = vi.hoisted(() => ({
  subs: [] as Row[],
  invoices: [] as Row[],
  refunds: [] as Row[],
  disputed: new Set<string>(),
  createError: null as Error | null,
  onCreate: null as null | (() => Promise<unknown>),
  onInvoices: null as null | (() => unknown),
  otherAccount: false,
  enabled: true,
  mails: [] as { subject: string; text: string }[],
}));
vi.mock("./mail.js", async (original) => ({
  ...(await original<typeof import("./mail.js")>()),
  sendMail: async (mail: (typeof h.mails)[number]) => h.mails.push(mail),
}));
vi.mock("./queue.js", () => ({ Queues: {}, enqueue: vi.fn() }));
vi.mock("./storage-cleanup.js", () => ({
  enqueueTenantStorageCleanup: async () => {},
  tenantStoragePrefix: () => "t/",
}));
vi.mock("../config.js", async (original) => {
  const { config } = await original<typeof import("../config.js")>();
  return { config: { ...config, BILLING_ENABLED: true, STRIPE_SECRET_KEY: "test" } };
});
vi.mock("./stripe-client.js", () => {
  const missing = () =>
    Object.assign(new Error("No such object"), { statusCode: 404, code: "resource_missing" });
  const list = async function* (rows: () => unknown[]) {
    if (h.otherAccount) throw missing();
    yield* rows();
  };
  const sub = (id: string) => {
    const found = !h.otherAccount && h.subs.find((s) => s.id === id);
    if (!found) throw missing();
    return found;
  };
  const stripe = {
    checkout: { sessions: { list: () => list(() => []) } },
    customers: { listBalanceTransactions: () => list(() => []) },
    subscriptions: {
      list: () => list(() => h.subs),
      retrieve: async (id: string) => sub(id),
      cancel: async (id: string) => Object.assign(sub(id), { status: "canceled" }),
    },
    invoices: {
      list: async function* (p: Row) {
        yield* list(() =>
          h.invoices.filter((i) => i.sub === p.subscription && (!p.status || i.status === p.status))
        );
        h.onInvoices?.();
      },
    },
    invoicePayments: {
      list: (p: Row) =>
        list(() =>
          h.invoices
            .filter((i) => i.id === p.invoice)
            .map((i) => ({ amount_paid: i.amount_paid, payment: { payment_intent: `pi_${i.id}` } }))
        ),
    },
    paymentIntents: {
      retrieve: async (id: string) => {
        const open = h.invoices.find((i) => `pi_${i.id}` === id)?.status === "open";
        return {
          id,
          status: open ? "processing" : "succeeded",
          latest_charge: id.replace("pi_", "ch_"),
        };
      },
    },
    charges: {
      retrieve: async (id: string) => ({
        id, status: "succeeded", currency: "eur", disputed: h.disputed.has(id),
      }),
    },
    refunds: {
      list: (p: Row) => list(() => h.refunds.filter((r) => r.charge === p.charge)),
      create: async (p: Row) => {
        await h.onCreate?.();
        if (h.createError) throw h.createError;
        const refund = { ...p, id: `re_${p.charge}`, status: "succeeded", currency: "eur" };
        h.refunds.push(refund);
        return refund;
      },
    },
  };
  return { getStripe: () => stripe, isStripeEnabled: () => h.enabled };
});

import { prisma } from "../db.js";
import { refundEarlyDeletion } from "./early-deletion-refund.js";
import {
  cancelDeletion,
  executeHardDeletion,
  requestDeletion,
  retrySubscriptionCancellations,
} from "./tenant-deletion.js";

const DAY = 86_400_000;
const DOWN = new Error("Stripe is down");
const TOO_OLD = Object.assign(new Error("too old"), { type: "StripeInvalidRequestError" });
const PERIOD_END = new Date(Date.now() + 25 * DAY);

describe.skipIf(!URL)("refund of an early deletion", () => {
  let planId: string;
  let id: string;
  let owner: string;
  const cleanUp = () =>
    prisma.tenant.deleteMany({ where: { slug: { startsWith: "refund-" } } });
  const get = () =>
    prisma.tenant.findUniqueOrThrow({ where: { id }, include: { subscription: true } });
  const set = (data: object) => prisma.tenant.update({ where: { id }, data });
  const audits = (what = "refunded") =>
    prisma.event.count({
      where: {
        targetId: id,
        action: what === "refused" ? "tenant.self_deletion_refund_refused" : "tenant.self_deletion_refunded",
      },
    });
  const refundMails = () => h.mails.filter((m) => /Refund for|Erstattung für/.test(m.subject));
  const refunded = () => h.refunds.map((r) => r.charge);
  const request = () => requestDeletion({ tenantId: id, requestedById: owner });
  const takeBack = () => cancelDeletion({ tenantId: id, cancelledById: owner });

  function bought(sub: string, daysAgo: number, status = "paid") {
    const created = Math.floor((Date.now() - daysAgo * DAY) / 1000);
    h.subs.push({ id: sub, status: "active", created, metadata: { lumio_tenant_id: id } });
    h.invoices.push({
      id: sub, sub, status, created, currency: "eur",
      amount_paid: status === "paid" ? 1900 : 0, post_payment_credit_notes_amount: 0,
    });
  }
  async function buyAgain(sub: string) {
    bought(sub, 0);
    await prisma.billingSubscription.update({
      where: { tenantId: id },
      data: {
        stripeSubscriptionId: sub, status: "active", readOnlySince: null, currentPeriodEnd: PERIOD_END,
      },
    });
  }

  beforeAll(async () => {
    const plan = await prisma.billingPlan.upsert({
      where: { slug: "refund-test" },
      create: { slug: "refund-test", name: "P" } as never,
      update: {},
    });
    planId = plan.id;
  });
  afterAll(async () => {
    await cleanUp();
    await prisma.billingPlan.deleteMany({ where: { slug: "refund-test" } });
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    Object.assign(h, {
      subs: [], invoices: [], refunds: [], disputed: new Set(), mails: [],
      createError: null, onCreate: null, onInvoices: null, otherAccount: false, enabled: true,
    });
    await cleanUp();
    id = randomUUID();
    const t = await prisma.tenant.create({
      data: {
        id,
        slug: `refund-${id}`,
        name: "Studio",
        stripeCustomerId: `cus_${id}`,
        users: { create: { email: `o@${id}.test`, passwordHash: "x", role: "owner" } },
        subscription: {
          create: {
            planId, status: "active", billingInterval: "monthly", currentPeriodEnd: PERIOD_END,
            stripeSubscriptionId: "sub_1", stripeSubscriptionCreatedAt: new Date(Date.now() - 5 * DAY),
          },
        },
      },
      include: { users: true },
    });
    owner = t.users[0].id;
    bought("sub_1", 5);
  });

  it("refunds once, and the studio is read-only when it is taken back", async () => {
    await request();
    await refundEarlyDeletion(id, { recheck: true });
    expect(await get()).toMatchObject({
      deletionRefundState: "settled", refundedSubscriptionIds: ["sub_1"],
    });
    await takeBack();
    const t = await get();
    expect(t.status).toBe("active");
    expect(t.subscription!.status).toBe("canceled");
    expect(t.subscription!.readOnlySince).toBeInstanceOf(Date);
    expect(refunded()).toEqual(["ch_sub_1"]);
    expect(await audits()).toBe(1);
    expect(refundMails()).toHaveLength(1);
  });

  it("never gives both: refund and cancellation at the same moment", async () => {
    for (let i = 0; i < 20; i++) {
      h.refunds = [];
      await set({
        status: "pending_deletion", selfDeletionRequestedAt: new Date(),
        deletionRefundState: null, deletionRefundRequestedAt: null, refundedSubscriptionIds: [],
        subscription: { update: { status: "active", readOnlySince: null } },
      });
      await Promise.all([refundEarlyDeletion(id), takeBack()]);
      const t = await get();
      expect(t.status).toBe("active");
      expect(t.subscription!.readOnlySince !== null).toBe(h.refunds.length > 0);
    }
  });

  it("two runs at once: one audit entry, one mail", async () => {
    await set({ status: "pending_deletion", selfDeletionRequestedAt: new Date() });
    await Promise.all([refundEarlyDeletion(id), refundEarlyDeletion(id)]);
    expect(await audits()).toBe(1);
    expect(refundMails()).toHaveLength(1);
  });

  it("keeps an owed refund open while the key belongs to another account", async () => {
    h.createError = DOWN;
    await request();
    h.createError = null;
    h.otherAccount = true;
    await retrySubscriptionCancellations();
    const t = await get();
    expect(t.deletionRefundState).toBe("pending");
    expect(t.stripeCancelError).toContain("sub_1");
    h.otherAccount = false;
    await retrySubscriptionCancellations();
    expect(refunded()).toEqual(["ch_sub_1"]);
  });

  it("does not delete the studio while a refund is owed and no key is set", async () => {
    h.createError = DOWN;
    await request();
    await set({ selfDeletionScheduledFor: new Date(Date.now() - 1000) });
    h.enabled = false;
    await expect(executeHardDeletion(id)).rejects.toThrow();
    expect((await get()).deletionRefundState).toBe("pending");
  });

  it("does not delete the studio while another run is refunding", async () => {
    await set({
      status: "pending_deletion",
      selfDeletionRequestedAt: new Date(Date.now() - 1000),
      selfDeletionScheduledFor: new Date(Date.now() - 1000),
    });
    // Starts in the deletion, before its own look at the refund.
    const cancel = h.subs[0];
    let other: Promise<unknown> | undefined;
    h.onCreate = () => new Promise((r) => setTimeout(r, 300));
    h.createError = DOWN;
    other = refundEarlyDeletion(id).catch(() => {});
    const result = await executeHardDeletion(id).catch(() => null);
    await other;
    expect(cancel.status).toBe("canceled");
    expect(result?.status).not.toBe("deleted");
    expect((await get()).deletionRefundState).toBe("pending");
  });

  it.each([
    ["was taken back before", async () => {
      h.createError = DOWN;
      await request();
      await takeBack();
      expect((await get()).subscription!.readOnlySince).toBeInstanceOf(Date);
      h.createError = TOO_OLD;
      await retrySubscriptionCancellations();
    }],
    ["is taken back meanwhile", async () => {
      h.createError = TOO_OLD;
      h.onCreate = async () => {
        h.onCreate = null;
        await takeBack();
      };
      await request();
    }],
  ])("gives the paid period back if Stripe refuses and the studio %s", async (_name, act) => {
    await act();
    const t = await get();
    expect(t.status).toBe("active");
    expect(t.subscription).toMatchObject({ readOnlySince: null, currentPeriodEnd: PERIOD_END });
    expect(t).toMatchObject({ deletionRefundState: "settled", refundedSubscriptionIds: [] });
    expect(await audits("refused")).toBe(1);
    expect(refundMails()).toEqual([]);
  });

  it("looks at a second request once the refund for the first was refused", async () => {
    h.createError = DOWN;
    await request();
    await takeBack();
    h.createError = null;
    h.disputed.add("ch_sub_1");
    await buyAgain("sub_2");
    await request();
    await retrySubscriptionCancellations();
    expect(refunded()).toEqual(["ch_sub_2"]);
  });

  it("waits for a bank debit that is still processing", async () => {
    Object.assign(h.invoices[0], { status: "open", amount_paid: 0 });
    await request();
    expect((await get()).deletionRefundState).toBeNull();
    Object.assign(h.invoices[0], { status: "paid", amount_paid: 1900 });
    await retrySubscriptionCancellations();
    expect(refunded()).toEqual(["ch_sub_1"]);
    expect((await get()).deletionRefundState).toBe("settled");
  });

  it("does not settle when the debit arrives while Stripe is being asked", async () => {
    Object.assign(h.invoices[0], { status: "open", amount_paid: 0 });
    h.onInvoices = () => Object.assign(h.invoices[0], { status: "paid", amount_paid: 1900 });
    await request();
    h.onInvoices = null;
    await retrySubscriptionCancellations();
    expect(refunded()).toEqual(["ch_sub_1"]);
  });

  it("refunds a later debit too, although the studio was taken back", async () => {
    const debit = { ...h.invoices[0], id: "debit", status: "open", amount_paid: 0 };
    h.invoices.push(debit);
    await request();
    expect(refunded()).toEqual(["ch_sub_1"]);
    await takeBack();
    await retrySubscriptionCancellations();
    expect((await get()).deletionRefundState).toBe("pending");
    Object.assign(debit, { status: "paid", amount_paid: 2900, created: (debit.created as number) + 1 });
    await retrySubscriptionCancellations();
    expect(refunded()).toEqual(["ch_sub_1", "ch_debit"]);
    expect((await get()).deletionRefundState).toBe("settled");
    expect(await audits()).toBe(2);
  });

  it("does not delete the studio while a debit is processing", async () => {
    Object.assign(h.invoices[0], { status: "open", amount_paid: 0 });
    await request();
    await set({ selfDeletionScheduledFor: new Date(Date.now() - 1000) });
    await expect(executeHardDeletion(id)).rejects.toThrow("processing");
    expect(await get()).toBeTruthy();
  });

  it("reports each refund once when a second one needs another try", async () => {
    await request();
    bought("sub_2", 0);
    h.createError = DOWN;
    await retrySubscriptionCancellations();
    h.createError = null;
    await retrySubscriptionCancellations();
    expect(refunded()).toEqual(["ch_sub_1", "ch_sub_2"]);
    expect(await audits()).toBe(2);
    expect(refundMails()).toHaveLength(2);
    expect(refundMails()[1].text).toContain("19");
    expect(refundMails()[1].text).not.toContain("38");
  });

  it("keeps the date of the first failure, also with a new plan", async () => {
    h.createError = DOWN;
    await request();
    await takeBack();
    await buyAgain("sub_2");
    await retrySubscriptionCancellations();
    const since = (await get()).stripeCancelFailedAt;
    expect(since).toBeInstanceOf(Date);
    await retrySubscriptionCancellations();
    const t = await get();
    expect(t.stripeCancelFailedAt).toEqual(since);
    expect(t.subscription).toMatchObject({ status: "active", readOnlySince: null });
    expect(h.subs[1].status).toBe("active");
  });
});
