import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Customer accounts (#100): the checks that keep a sign-in link or a
 * session from working where it must not — another studio, a disabled
 * customer, a used or expired link, customer accounts switched off.
 */
const tokenFindUnique = vi.hoisted(() => vi.fn());
const tokenUpdateMany = vi.hoisted(() => vi.fn());
const sessionFindUnique = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    customerLoginToken: { findUnique: tokenFindUnique, updateMany: tokenUpdateMany },
    customerSession: { findUnique: sessionFindUnique },
  },
}));

const svc = () => import("./customer-auth.js");

describe("redeemCustomerLoginToken", () => {
  beforeEach(() => {
    vi.resetModules();
    tokenFindUnique.mockReset();
    tokenUpdateMany.mockReset();
  });

  const row = (over: Record<string, unknown> = {}) => ({
    id: "t1",
    customerId: "c1",
    customer: { tenantId: "tenant-a", status: "active" },
    ...over,
  });

  it("redeems a valid token once and returns the customer", async () => {
    tokenFindUnique.mockResolvedValue(row());
    tokenUpdateMany.mockResolvedValue({ count: 1 });
    const { redeemCustomerLoginToken, hashCustomerToken } = await svc();
    expect(await redeemCustomerLoginToken("x".repeat(43), "tenant-a")).toBe("c1");
    expect(tokenFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tokenHash: hashCustomerToken("x".repeat(43)) } })
    );
    // used and expiry are checked in the same UPDATE, so two requests can't both win
    const arg = tokenUpdateMany.mock.calls[0][0];
    expect(arg.where.usedAt).toBeNull();
    expect(arg.where.expiresAt.gt).toBeInstanceOf(Date);
  });

  it("rejects a token from another studio", async () => {
    tokenFindUnique.mockResolvedValue(row());
    const { redeemCustomerLoginToken } = await svc();
    expect(await redeemCustomerLoginToken("x".repeat(43), "tenant-b")).toBeNull();
    expect(tokenUpdateMany).not.toHaveBeenCalled();
  });

  it("rejects a disabled customer", async () => {
    tokenFindUnique.mockResolvedValue(row({ customer: { tenantId: "tenant-a", status: "disabled" } }));
    const { redeemCustomerLoginToken } = await svc();
    expect(await redeemCustomerLoginToken("x".repeat(43), "tenant-a")).toBeNull();
  });

  it("rejects a used or expired token", async () => {
    tokenFindUnique.mockResolvedValue(row());
    tokenUpdateMany.mockResolvedValue({ count: 0 });
    const { redeemCustomerLoginToken } = await svc();
    expect(await redeemCustomerLoginToken("x".repeat(43), "tenant-a")).toBeNull();
  });

  it("rejects empty or oversized input without a lookup", async () => {
    const { redeemCustomerLoginToken } = await svc();
    expect(await redeemCustomerLoginToken("", "tenant-a")).toBeNull();
    expect(await redeemCustomerLoginToken("x".repeat(500), "tenant-a")).toBeNull();
    expect(tokenFindUnique).not.toHaveBeenCalled();
  });
});

describe("loadCustomer", () => {
  beforeEach(() => {
    vi.resetModules();
    sessionFindUnique.mockReset();
  });

  const session = (over: Record<string, unknown> = {}, customer: Record<string, unknown> = {}) => ({
    id: "s1",
    expiresAt: new Date(Date.now() + 60_000),
    customer: {
      id: "c1",
      tenantId: "tenant-a",
      email: "anna@werk.de",
      name: "Anna",
      orgId: "o1",
      locale: null,
      status: "active",
      org: { id: "o1", name: "Werk AG" },
      tenant: { customerAccountsEnabled: true, status: "active" },
      ...customer,
    },
    ...over,
  });
  const req = (tenantId = "tenant-a") =>
    ({ tenantId, cookies: { lumio_customer: "y".repeat(43) } }) as never;

  it("returns the customer for a valid session on the right studio", async () => {
    sessionFindUnique.mockResolvedValue(session());
    const { loadCustomer } = await svc();
    const ctx = await loadCustomer(req());
    expect(ctx?.customer.id).toBe("c1");
    expect(ctx?.org?.name).toBe("Werk AG");
  });

  it("ignores the session on another studio's domain", async () => {
    sessionFindUnique.mockResolvedValue(session());
    const { loadCustomer } = await svc();
    expect(await loadCustomer(req("tenant-b"))).toBeNull();
  });

  it("ignores expired sessions, disabled customers and switched-off studios", async () => {
    const { loadCustomer } = await svc();
    sessionFindUnique.mockResolvedValue(session({ expiresAt: new Date(Date.now() - 1) }));
    expect(await loadCustomer(req())).toBeNull();
    sessionFindUnique.mockResolvedValue(session({}, { status: "disabled" }));
    expect(await loadCustomer(req())).toBeNull();
    sessionFindUnique.mockResolvedValue(
      session({}, { tenant: { customerAccountsEnabled: false, status: "active" } })
    );
    expect(await loadCustomer(req())).toBeNull();
    sessionFindUnique.mockResolvedValue(
      session({}, { tenant: { customerAccountsEnabled: true, status: "suspended" } })
    );
    expect(await loadCustomer(req())).toBeNull();
  });

  it("needs a cookie", async () => {
    const { loadCustomer } = await svc();
    expect(await loadCustomer({ tenantId: "tenant-a", cookies: {} } as never)).toBeNull();
    expect(sessionFindUnique).not.toHaveBeenCalled();
  });
});

describe("customerGrantWhere", () => {
  it("covers the contact and, if any, the company", async () => {
    const { customerGrantWhere } = await svc();
    const base = { id: "c1", tenantId: "t", email: "", name: null, locale: null };
    expect(customerGrantWhere({ ...base, orgId: "o1" })).toEqual({
      tenantId: "t",
      OR: [{ customerId: "c1" }, { orgId: "o1" }],
    });
    expect(customerGrantWhere({ ...base, orgId: null })).toEqual({
      tenantId: "t",
      OR: [{ customerId: "c1" }],
    });
  });
});
