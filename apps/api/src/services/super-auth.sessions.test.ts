import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A super-admin session is created only under the lock on the super-admin
 * row and only for the password that was checked. Changing the password or
 * turning 2FA off by the command line ends all sessions under the same lock,
 * so no login checked earlier survives it.
 */

const db = vi.hoisted(() => ({
  rows: [] as object[],
  order: [] as string[],
  create: vi.fn(),
  deleteMany: vi.fn(),
  update: vi.fn(),
}));
vi.mock("../db.js", () => {
  const tx = {
    $queryRaw: vi.fn(async (sql: TemplateStringsArray) => {
      db.order.push(/FROM super_admins[\s\S]*FOR NO KEY UPDATE/.test(sql.join("?")) ? "lock" : "?");
      return db.rows;
    }),
    superAdmin: { update: db.update },
    superAdminSession: { create: db.create, deleteMany: db.deleteMany },
  };
  return { prisma: { $transaction: vi.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)) } };
});

import { changeSuperAdminCredentials, createSuperAdminSession } from "./super-auth.js";

beforeEach(() => {
  vi.clearAllMocks();
  db.rows = [{ passwordHash: "h1" }];
  db.order = [];
  db.create.mockImplementation(async () => (db.order.push("create"), { id: "s1" }));
  db.update.mockImplementation(async () => void db.order.push("update"));
  db.deleteMany.mockImplementation(async () => (db.order.push("delete"), { count: 3 }));
});

describe("createSuperAdminSession", () => {
  const login = () => createSuperAdminSession({ superAdminId: "sa1", passwordHash: "h1" });

  it("locks the row, then creates the session", async () => {
    expect(await login()).toMatchObject({ token: expect.any(String) });
    expect(db.order).toEqual(["lock", "create"]);
  });

  it.each([
    ["the password was changed", [{ passwordHash: "h2" }]],
    ["the super admin is gone", []],
  ])("creates nothing when %s meanwhile", async (_name, rows) => {
    db.rows = rows;
    expect(await login()).toBeNull();
    expect(db.create).not.toHaveBeenCalled();
  });
});

describe("changeSuperAdminCredentials", () => {
  it("ends all sessions in the transaction of the change and reports how many", async () => {
    const data = { passwordHash: "h2" };
    expect(await changeSuperAdminCredentials("sa1", data)).toBe(3);
    expect(db.update).toHaveBeenCalledWith({ where: { id: "sa1" }, data });
    expect(db.deleteMany).toHaveBeenCalledWith({ where: { superAdminId: "sa1" } });
    // The update takes the row lock, so it comes first.
    expect(db.order).toEqual(["update", "delete"]);
  });
});
