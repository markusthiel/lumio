import { beforeEach, describe, expect, it, vi } from "vitest";

const updateMany = vi.hoisted(() => vi.fn());
vi.mock("../db.js", () => ({ prisma: { passwordResetToken: { updateMany } } }));

import { prisma } from "../db.js";
import { claimSetupToken } from "./setupToken.js";

/** Two requests may look up the same unused token at the same moment. Only
 *  the one whose conditional write hits the row may go on. */
describe("claimSetupToken", () => {
  beforeEach(() => updateMany.mockReset());

  it("marks the token used only while it is unused and not expired", async () => {
    updateMany.mockResolvedValue({ count: 1 });
    expect(await claimSetupToken(prisma, "tok1")).toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "tok1", usedAt: null, expiresAt: { gt: expect.any(Date) } },
      data: { usedAt: expect.any(Date) },
    });
  });

  it("reports false when another request was faster", async () => {
    updateMany.mockResolvedValue({ count: 0 });
    expect(await claimSetupToken(prisma, "tok1")).toBe(false);
  });
});
