import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Sessions and API tokens are created under the lock on the user row, and
 * only if the account still is what the caller checked. A password change or
 * a disable deletes the user's sessions and tokens under the same lock, so
 * one created at the same moment is either deleted with them or refused.
 */

vi.hoisted(() => {
  process.env.BILLING_ENABLED = "true";
});
const db = vi.hoisted(() => ({
  tenant: [] as object[],
  user: [] as object[],
  order: [] as string[],
  sessionCreate: vi.fn(),
  sessionCount: vi.fn(),
  tokenCreate: vi.fn(),
  tokenCount: vi.fn(),
}));
vi.mock("../db.js", () => {
  const tx = {
    $queryRaw: vi.fn(async (sql: TemplateStringsArray) => {
      const text = sql.join("?");
      const table = /FROM tenants/.test(text) ? "tenant" : "user";
      db.order.push(`${table} ${/FOR [A-Z ]+/.exec(text)?.[0].trim()}`);
      return db[table];
    }),
    session: { create: db.sessionCreate, count: db.sessionCount },
    apiToken: { create: db.tokenCreate, count: db.tokenCount },
    user: { update: vi.fn() },
  };
  return { prisma: { $transaction: vi.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)) } };
});

import { createApiToken } from "./apiToken.js";
import { createSession } from "./auth.js";

const USER = { status: "active", role: "owner", email: "a@example.com", passwordHash: "h1" };

beforeEach(() => {
  vi.clearAllMocks();
  db.tenant = [{ status: "active" }];
  db.user = [USER];
  db.order = [];
  db.sessionCreate.mockImplementation(async () => (db.order.push("write"), { id: "s1" }));
  db.tokenCreate.mockImplementation(async () => (db.order.push("write"), { id: "t1" }));
  db.sessionCount.mockResolvedValue(1);
  db.tokenCount.mockResolvedValue(0);
});

const PATHS = [
  { name: "createSession", write: db.sessionCreate, run: () => createSession({ userId: "u1" }) },
  {
    name: "createApiToken",
    write: db.tokenCreate,
    run: () => createApiToken({ userId: "u1", sessionId: "s1", name: "LR" }),
  },
];

describe.each(PATHS)("$name", ({ write, run }) => {
  it("locks tenant, then user, then writes", async () => {
    expect(await run()).not.toBeNull();
    expect(db.order).toEqual(["tenant FOR SHARE", "user FOR NO KEY UPDATE", "write"]);
  });

  it("allows a studio in the deletion grace period, like the login does", async () => {
    db.tenant = [{ status: "pending_deletion" }];
    expect(await run()).not.toBeNull();
  });

  it.each([
    ["the user was disabled", () => (db.user = [{ ...USER, status: "disabled" }])],
    ["the user is gone", () => (db.user = [])],
    ["the studio was archived", () => (db.tenant = [{ status: "archived" }])],
  ])("creates nothing when %s", async (_name, change) => {
    change();
    expect(await run()).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });
});

describe("createSession after a password check", () => {
  const login = () => createSession({ userId: "u1", passwordHash: "h1" });

  it("creates the session while that password is the current one", async () => {
    expect(await login()).not.toBeNull();
  });

  it("creates nothing when the password was changed meanwhile", async () => {
    db.user = [{ ...USER, passwordHash: "h2" }];
    expect(await login()).toBeNull();
    expect(db.sessionCreate).not.toHaveBeenCalled();
  });
});

describe("createApiToken", () => {
  const mint = () => createApiToken({ userId: "u1", sessionId: "s1", name: "LR" });

  it("creates nothing when the session was ended meanwhile", async () => {
    db.sessionCount.mockResolvedValue(0);
    expect(await mint()).toBeNull();
    expect(db.tokenCreate).not.toHaveBeenCalled();
  });

  it("accepts a request made with an API token that still exists", async () => {
    db.sessionCount.mockResolvedValue(0);
    db.tokenCount.mockResolvedValue(1);
    expect(await mint()).not.toBeNull();
    expect(db.tokenCount).toHaveBeenCalledWith({ where: { id: "s1", userId: "u1" } });
  });
});

describe("a studio suspended by billing", () => {
  const session = () => createSession({ userId: "u1" });
  beforeEach(() => {
    db.tenant = [{ status: "suspended", billingSuspendedAt: new Date() }];
  });

  it("gives its owner a session for the billing page", async () => {
    expect(await session()).toMatchObject({ billingOnly: true });
  });

  it("gives its owner no API token", async () => {
    expect(await createApiToken({ userId: "u1", sessionId: "s1", name: "LR" })).toBeNull();
    expect(db.tokenCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["an admin", () => (db.user = [{ ...USER, role: "admin" }]), session],
    ["a member", () => (db.user = [{ ...USER, role: "member" }]), session],
    ["the owner, once a super admin suspended by hand",
      () => (db.tenant = [{ status: "suspended", billingSuspendedAt: null }]), session],
    ["a super admin impersonating the owner", () => {},
      () => createSession({ userId: "u1", impersonatedBySuperAdminId: "sa1" })],
  ])("gives %s no session", async (_name, change, create) => {
    change();
    expect(await create()).toBeNull();
    expect(db.sessionCreate).not.toHaveBeenCalled();
  });

  it("an operational studio gets a normal session", async () => {
    db.tenant = [{ status: "active", billingSuspendedAt: null }];
    expect(await session()).toMatchObject({ billingOnly: false });
  });
});
