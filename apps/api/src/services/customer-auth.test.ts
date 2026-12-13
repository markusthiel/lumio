import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Customer accounts (#100): the checks that keep a sign-in link or a
 * session from working where it must not — another studio, a disabled
 * customer, a used or expired link, customer accounts switched off.
 */
const tokenFindUnique = vi.hoisted(() => vi.fn());
const tokenUpdateMany = vi.hoisted(() => vi.fn());
const sessionFindUnique = vi.hoisted(() => vi.fn());
const grantFindMany = vi.hoisted(() => vi.fn());
const grantCount = vi.hoisted(() => vi.fn());
const accessFindUnique = vi.hoisted(() => vi.fn());
const galleryFindUnique = vi.hoisted(() => vi.fn());
const folderFindMany = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    customerLoginToken: { findUnique: tokenFindUnique, updateMany: tokenUpdateMany },
    customerSession: { findUnique: sessionFindUnique },
    customerGrant: { findMany: grantFindMany, count: grantCount },
    galleryAccess: { findUnique: accessFindUnique },
    gallery: { findUnique: galleryFindUnique },
    galleryFolder: { findMany: folderFindMany },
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


describe("gallery access through the portal (#100, part 2)", () => {
  beforeEach(() => {
    vi.resetModules();
    sessionFindUnique.mockReset();
    grantFindMany.mockReset();
    grantCount.mockReset();
    accessFindUnique.mockReset();
    galleryFindUnique.mockReset();
    folderFindMany.mockReset();
  });

  const access = (id: string, day: number) => ({
    id,
    createdAt: new Date(`2026-12-0${day}T10:00:00Z`),
    passwordHash: null,
  });

  it("prefers the customer's own access over the company's", async () => {
    const { pickCustomerAccess } = await svc();
    const best = pickCustomerAccess([
      { customerId: null, galleryAccess: access("org", 1) },
      { customerId: "c1", galleryAccess: access("own", 5) },
    ]);
    expect(best?.galleryAccess?.id).toBe("own");
  });

  it("takes the oldest among equals and ignores grants without access", async () => {
    const { pickCustomerAccess } = await svc();
    expect(
      pickCustomerAccess([
        { customerId: null, galleryAccess: null },
        { customerId: null, galleryAccess: access("newer", 4) },
        { customerId: null, galleryAccess: access("older", 2) },
      ])?.galleryAccess?.id
    ).toBe("older");
    expect(pickCustomerAccess([])).toBeNull();
  });

  const session = (over: Record<string, unknown> = {}) => ({
    id: "s1",
    expiresAt: new Date(Date.now() + 86_400_000),
    customer: {
      id: "c1",
      tenantId: "t1",
      email: "anna@werk.de",
      name: "Anna",
      orgId: "o1",
      locale: null,
      status: "active",
      org: { id: "o1", name: "Werk AG" },
      tenant: { customerAccountsEnabled: true, status: "active" },
      ...over,
    },
  });
  const req = (cookie = true) =>
    ({ tenantId: "t1", cookies: cookie ? { lumio_customer: "x".repeat(43) } : {} }) as never;

  it("prefers a directly assigned share over one created through a folder", async () => {
    const { pickCustomerAccess } = await svc();
    const best = pickCustomerAccess([
      { customerId: "c1", viaFolderGrantId: "fg1", galleryAccess: access("viaFolder", 1) },
      { customerId: null, viaFolderGrantId: null, galleryAccess: access("orgDirect", 5) },
    ]);
    expect(best?.galleryAccess?.id).toBe("orgDirect");
  });

  it("does not query anything without the customer cookie", async () => {
    const { customerGalleryAccess } = await svc();
    expect(await customerGalleryAccess(req(false), { id: "g1", tenantId: "t1" })).toBeNull();
    expect(sessionFindUnique).not.toHaveBeenCalled();
  });

  it("finds the access for the customer and their company, never across studios", async () => {
    sessionFindUnique.mockResolvedValue(session());
    grantFindMany.mockResolvedValue([
      { customerId: null, galleryAccess: access("org", 1) },
    ]);
    const { customerGalleryAccess } = await svc();
    expect(await customerGalleryAccess(req(), { id: "g1", tenantId: "t1", folderId: null })).toEqual({
      customerId: "c1",
      accessId: "org",
      passwordHash: null,
    });
    const where = grantFindMany.mock.calls[0][0].where;
    expect(where.tenantId).toBe("t1");
    expect(where.OR).toEqual([{ customerId: "c1" }, { orgId: "o1" }]);
    expect(where.galleryAccess.galleryId).toBe("g1");

    // A gallery of another studio: no lookup of grants at all.
    grantFindMany.mockClear();
    expect(await customerGalleryAccess(req(), { id: "g2", tenantId: "t2", folderId: null })).toBeNull();
    expect(grantFindMany).not.toHaveBeenCalled();
  });

  it("closes a portal-opened gallery once the access is taken away", async () => {
    sessionFindUnique.mockResolvedValue(session());
    accessFindUnique.mockResolvedValue({
      galleryId: "g1",
      gallery: { folderId: null, tenantId: "t1" },
    });
    const { customerStillHasAccess } = await svc();
    grantFindMany.mockResolvedValue([
      { customerId: "c1", viaFolderGrantId: null, viaFolderGrant: null, galleryAccess: access("a1", 1) },
    ]);
    expect(await customerStillHasAccess(req(), "c1", "a1")).toBe(true);
    grantFindMany.mockResolvedValue([]);
    expect(await customerStillHasAccess(req(), "c1", "a1")).toBe(false);
    // Another customer signed in in the same browser: not theirs.
    grantFindMany.mockResolvedValue([
      { customerId: "c1", viaFolderGrantId: null, viaFolderGrant: null, galleryAccess: access("a1", 1) },
    ]);
    expect(await customerStillHasAccess(req(), "c2", "a1")).toBe(false);
    // Disabled customer.
    sessionFindUnique.mockResolvedValue(session({ status: "disabled" }));
    expect(await customerStillHasAccess(req(), "c1", "a1")).toBe(false);
  });

  it("drops a share created through a folder once the gallery leaves the folder", async () => {
    sessionFindUnique.mockResolvedValue(session());
    // Werk AG (f1) › Stuttgart (f2); Archiv (f3) elsewhere.
    folderFindMany.mockResolvedValue([
      { id: "f1", parentId: null, name: "Werk AG" },
      { id: "f2", parentId: "f1", name: "Stuttgart" },
      { id: "f3", parentId: null, name: "Archiv" },
    ]);
    const derived = {
      customerId: null,
      viaFolderGrantId: "fg1",
      viaFolderGrant: { folderId: "f1" },
      galleryAccess: access("a1", 1),
    };
    grantFindMany.mockResolvedValue([derived]);
    const { customerStillHasAccess } = await svc();
    accessFindUnique.mockResolvedValue({ galleryId: "g1", gallery: { folderId: "f2", tenantId: "t1" } });
    expect(await customerStillHasAccess(req(), "c1", "a1")).toBe(true);
    accessFindUnique.mockResolvedValue({ galleryId: "g1", gallery: { folderId: "f3", tenantId: "t1" } });
    expect(await customerStillHasAccess(req(), "c1", "a1")).toBe(false);
  });
});
