import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateSecret } from "otplib";

/** One in-memory row per table. updateMany honours the step condition the
 *  way the database does. */
const db = vi.hoisted(() => ({
  user: {} as Record<string, unknown>,
  superAdmin: {} as Record<string, unknown>,
}));
vi.mock("../db.js", () => {
  const table = (name: "user" | "superAdmin") => ({
    findUnique: vi.fn(async () => ({ ...db[name] })),
    update: vi.fn(async ({ data }) => Object.assign(db[name], data)),
    updateMany: vi.fn(async ({ where, data }) => {
      const last = db[name].totpLastStep as number | null;
      const lt = where.OR?.find((c: { totpLastStep: unknown }) => c.totpLastStep !== null)
        ?.totpLastStep.lt;
      if (where.totpSecret !== db[name].totpSecret) return { count: 0 };
      if (last !== null && !(last < lt)) return { count: 0 };
      Object.assign(db[name], data);
      return { count: 1 };
    }),
  });
  return { prisma: { user: table("user"), superAdmin: table("superAdmin") } };
});

import { _generateForTest, activateTotp, disableTotp, verifyTotpForUser } from "./totp.js";
import { activateSuperTotp, verifySuperTotp } from "./super-totp.js";

/** A code is valid for its 30 second step. Whoever sees it being typed must
 *  not be able to use it a second time within that step. */
describe.each([
  {
    name: "studio user",
    row: "user" as const,
    verify: async (t: string) => verifyTotpForUser("x", t),
    activate: (t: string) => activateTotp("x", t),
  },
  {
    name: "super admin",
    row: "superAdmin" as const,
    verify: async (t: string) => (await verifySuperTotp("x", t)) !== null,
    activate: (t: string) => activateSuperTotp("x", t),
  },
])("TOTP code of a $name", ({ row, verify, activate }) => {
  let secret: string;
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-01-01T00:00:05Z"), toFake: ["Date"] });
    secret = generateSecret();
    db[row] = { totpEnabled: true, totpSecret: secret, totpLastStep: null, totpBackupCodes: null };
    return () => vi.useRealTimers();
  });

  it("is accepted once", async () => {
    const code = await _generateForTest(secret);
    expect(await verify(code)).toBe(true);
    expect(await verify(code)).toBe(false);
  });

  it("is accepted once for two requests at the same moment", async () => {
    const code = await _generateForTest(secret);
    const res = await Promise.all([verify(code), verify(code)]);
    expect(res.filter(Boolean)).toHaveLength(1);
  });

  it("does not block the code of the next step", async () => {
    expect(await verify(await _generateForTest(secret))).toBe(true);
    vi.setSystemTime(new Date("2026-01-01T00:00:35Z"));
    expect(await verify(await _generateForTest(secret))).toBe(true);
  });

  it("that activated 2FA does not also log in", async () => {
    db[row].totpEnabled = false;
    const code = await _generateForTest(secret);
    await activate(code);
    expect(await verify(code)).toBe(false);
  });
});

describe("disableTotp", () => {
  it("forgets the last step together with the secret", async () => {
    const secret = generateSecret();
    db.user = { totpEnabled: true, totpSecret: secret, totpLastStep: null, totpBackupCodes: null };
    expect(await disableTotp("x", await _generateForTest(secret))).toBe(true);
    expect(db.user).toMatchObject({ totpEnabled: false, totpSecret: null, totpLastStep: null });
  });
});
