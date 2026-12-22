import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** In-memory user row whose updateMany honours the condition on the stored
 *  list, like the database does. Reads see the row as it is right then. */
const db = vi.hoisted(() => ({
  user: {
    totpEnabled: true,
    totpSecret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
    totpBackupCodes: "" as string | null,
  },
}));
vi.mock("../db.js", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async () => ({ ...db.user })),
      update: vi.fn(async ({ data }) => Object.assign(db.user, data)),
      updateMany: vi.fn(async ({ where, data }) => {
        if (where.totpBackupCodes !== db.user.totpBackupCodes) return { count: 0 };
        Object.assign(db.user, data);
        return { count: 1 };
      }),
    },
  },
}));

import { verifyTotpForUser } from "./totp.js";

const hash = (raw: string) => createHash("sha256").update(raw).digest("hex");

describe("backup codes of a studio user", () => {
  beforeEach(() => {
    db.user.totpBackupCodes = [hash("aaaa111111"), hash("bbbb222222")].join(",");
  });

  it("accepts a code once and removes it", async () => {
    expect(await verifyTotpForUser("u1", "aaaa-111111")).toBe(true);
    expect(db.user.totpBackupCodes).toBe(hash("bbbb222222"));
    expect(await verifyTotpForUser("u1", "aaaa-111111")).toBe(false);
  });

  it("accepts the same code only once for two requests at the same moment", async () => {
    const res = await Promise.all([
      verifyTotpForUser("u1", "aaaa-111111"),
      verifyTotpForUser("u1", "aaaa-111111"),
    ]);
    expect(res.filter(Boolean)).toHaveLength(1);
  });

  it("does not bring a used code back when two codes are used at once", async () => {
    const res = await Promise.all([
      verifyTotpForUser("u1", "aaaa-111111"),
      verifyTotpForUser("u1", "bbbb-222222"),
    ]);
    const left = (db.user.totpBackupCodes ?? "").split(",").filter(Boolean);
    expect(left).toHaveLength(2 - res.filter(Boolean).length);
    if (res[0]) expect(left).not.toContain(hash("aaaa111111"));
    if (res[1]) expect(left).not.toContain(hash("bbbb222222"));
  });
});
