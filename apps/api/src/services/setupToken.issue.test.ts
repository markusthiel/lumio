import { beforeEach, describe, expect, it, vi } from "vitest";

const queryRaw = vi.hoisted(() => vi.fn());
const updateMany = vi.hoisted(() => vi.fn());
const create = vi.hoisted(() => vi.fn());
vi.mock("../db.js", () => {
  const tx = { $queryRaw: queryRaw, passwordResetToken: { updateMany, create } };
  return { prisma: { $transaction: vi.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)) } };
});

import { createSetupTokenIf } from "./setupToken.js";

/**
 * A link may only be created for the account as the caller checked it. The
 * user row is locked and read again first: a password change or a disable
 * that runs at the same moment either comes later and closes the new link,
 * or came first and the condition no longer holds.
 */
describe("createSetupTokenIf", () => {
  const row = { status: "active", email: "a@example.com", passwordHash: "h1" };
  const issue = () =>
    createSetupTokenIf({ userId: "u1", kind: "reset" }, (u) => u.passwordHash === "h1");

  beforeEach(() => {
    queryRaw.mockReset().mockResolvedValue([row]);
    updateMany.mockReset().mockResolvedValue({ count: 0 });
    create.mockReset().mockResolvedValue({ id: "tok1" });
  });

  it("locks the user row before it touches the tokens", async () => {
    expect(await issue()).toMatchObject({ tokenId: "tok1", token: expect.any(String) });
    expect(queryRaw.mock.calls[0][0].join("?")).toMatch(/FOR NO KEY UPDATE/);
    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      updateMany.mock.invocationCallOrder[0]
    );
  });

  it.each([
    ["the account changed", [{ ...row, passwordHash: "h2" }]],
    ["the user is gone", []],
  ])("creates nothing when %s", async (_name, rows) => {
    queryRaw.mockResolvedValue(rows);
    expect(await issue()).toBeNull();
    expect(updateMany).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});
