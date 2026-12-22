import { vi } from "vitest";

/**
 * In-memory stand-ins for the print payment tests: one order table with
 * real "where" conditions (so conditional updates can lose a race), and a
 * Stripe client that records its calls. Nothing here talks to Stripe.
 */
type Row = Record<string, unknown>;

export const store = {
  orders: [] as Row[],
  events: [] as Row[],
  connect: [] as Row[],
};

export function addOrder(overrides: Row = {}): Row {
  const order: Row = {
    id: "o1",
    orderNumber: "LP-1",
    tenantId: "t1",
    status: "pending_payment",
    paymentMode: "stripe_connect",
    isPickupDelivery: false,
    stripePaymentIntentId: "pi_1",
    stripeChargeId: null,
    refundMethod: null,
    totalCents: 2500,
    applicationFeeCents: 0,
    currency: "EUR",
    guestEmail: "buyer@example.test",
    paidAt: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  };
  store.orders.push(order);
  return order;
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === "OR") return (cond as Row[]).some((w) => matches(row, w));
    const value = row[key];
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      const c = cond as Row;
      if ("path" in c) {
        const inner = (c.path as string[]).reduce<unknown>(
          (v, k) => (v as Row | null | undefined)?.[k],
          value
        );
        return inner === c.equals;
      }
      if ("in" in c && !(c.in as unknown[]).includes(value)) return false;
      if ("not" in c && value === c.not) return false;
      if ("lt" in c && !((value as Date) < (c.lt as Date))) return false;
      if ("gt" in c && !((value as string) > (c.gt as string))) return false;
      return true;
    }
    return value === cond;
  });
}

/** Runs between reading an order and writing it, to stage a race. */
export const hooks: { beforeUpdate: null | (() => void) } = { beforeUpdate: null };

const printOrder = {
  findUnique: async ({ where }: { where: Row }) => {
    const row = store.orders.find((o) => matches(o, where));
    return row ? { ...row } : null;
  },
  findMany: async ({ where, take }: { where: Row; take?: number }) =>
    store.orders
      .filter((o) => matches(o, where))
      .sort((a, b) => String(a.id).localeCompare(String(b.id)))
      .slice(0, take)
      .map((o) => ({ ...o })),
  updateMany: async ({ where, data }: { where: Row; data: Row }) => {
    hooks.beforeUpdate?.();
    hooks.beforeUpdate = null;
    const rows = store.orders.filter((o) => matches(o, where));
    for (const row of rows) Object.assign(row, data);
    return { count: rows.length };
  },
  update: async ({ where, data }: { where: Row; data: Row }) => {
    hooks.beforeUpdate?.();
    hooks.beforeUpdate = null;
    const { events, ...fields } = data as Row & { events?: { create: Row } };
    const row = store.orders.find((o) => matches(o, where));
    if (!row) throw new Error("not found");
    Object.assign(row, fields);
    if (events) store.events.push(events.create);
    return row;
  },
  count: async ({ where }: { where: Row }) =>
    store.orders.filter((o) => matches(o, where)).length,
};
const printOrderEvent = {
  findFirst: async ({ where }: { where: Row }) =>
    store.events.find((e) => matches(e, where)) ?? null,
  create: async ({ data }: { data: Row }) => {
    store.events.push(data);
    return data;
  },
};

export const fakePrisma = {
  printOrder,
  printOrderEvent,
  tenantStripeConnect: {
    findUnique: async ({ where }: { where: Row }) =>
      store.connect.find((c) => matches(c, where)) ?? null,
    delete: async () => store.connect.pop(),
  },
  $queryRaw: async () => [],
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(fakePrisma),
};

export const stripe = {
  paymentIntents: { create: vi.fn(), retrieve: vi.fn(), cancel: vi.fn() },
  refunds: { create: vi.fn(), list: vi.fn() },
  accounts: { del: vi.fn() },
};

/** The setting the tests can take away: see the config mocks. */
export const settings: { STRIPE_SECRET_KEY: string | undefined } = {
  STRIPE_SECRET_KEY: "placeholder",
};

/** Errors as the Stripe client throws them. */
export const stripeErrors = {
  intentMissing: () =>
    Object.assign(new Error("No such payment_intent"), {
      type: "StripeInvalidRequestError",
      code: "resource_missing",
      statusCode: 404,
    }),
  accountInvalid: () =>
    Object.assign(new Error("no access to account"), {
      type: "StripePermissionError",
      code: "account_invalid",
      statusCode: 403,
    }),
  other: (type: string, statusCode?: number, code?: string) =>
    Object.assign(new Error(type), { type, statusCode, code }),
};

export function resetPaymentFakes(): void {
  store.orders.length = 0;
  store.events.length = 0;
  store.connect.length = 0;
  store.connect.push({
    tenantId: "t1",
    stripeConnectedAccountId: "acct_1",
    chargesEnabled: true,
    createdAt: new Date("2026-11-01T00:00:00Z"),
  });
  hooks.beforeUpdate = null;
  settings.STRIPE_SECRET_KEY = "placeholder";
  for (const group of Object.values(stripe)) {
    for (const fn of Object.values(group)) fn.mockReset();
  }
  stripe.paymentIntents.retrieve.mockResolvedValue({
    id: "pi_1",
    status: "requires_payment_method",
  });
  stripe.paymentIntents.cancel.mockResolvedValue({ id: "pi_1", status: "canceled" });
  stripe.refunds.list.mockResolvedValue({ data: [] });
  stripe.refunds.create.mockResolvedValue({ id: "re_1", status: "succeeded" });
}

export const eventsOf = (type: string) =>
  store.events.filter((e) => e.eventType === type);
