import { beforeEach, describe, expect, it, vi } from "vitest";

const updateMany = vi.hoisted(() => vi.fn());
vi.mock("../db.js", () => ({ prisma: { passwordResetToken: { updateMany } } }));

import { prisma } from "../db.js";
import { revokeOpenTokens } from "./setupToken.js";

/**
 * One helper closes every open mailed link of a user, whatever its kind.
 * createSetupToken() only replaces links of the same kind, so without this a
 * reset link or a pending email change survives a password change.
 */
describe("revokeOpenTokens", () => {
  beforeEach(() => {
    updateMany.mockReset().mockResolvedValue({ count: 2 });
  });

  it("marks all unused tokens of the user as used, without a kind filter", async () => {
    await revokeOpenTokens(prisma, "u1");
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { userId: "u1", usedAt: null },
      data: { usedAt: expect.any(Date) },
    });
  });
});
