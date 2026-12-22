import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The command line ends the sessions of an existing super admin when it
 *  changes the password or turns 2FA off, and says so. */

const findUnique = vi.hoisted(() => vi.fn());
const create = vi.hoisted(() => vi.fn());
const change = vi.hoisted(() => vi.fn());
const disconnect = vi.hoisted(() => vi.fn());
vi.mock("../db.js", () => ({
  prisma: { superAdmin: { findUnique, create }, $disconnect: disconnect },
}));
vi.mock("../services/auth.js", () => ({ hashPassword: vi.fn().mockResolvedValue("new-hash") }));
vi.mock("../services/super-auth.js", () => ({ changeSuperAdminCredentials: change }));

// The script holds a reference to this array, so it is changed in place.
const argv = [...process.argv];
let output = "";

async function run(...args: string[]) {
  process.argv.splice(2, process.argv.length, "--email=Ops@example.com", ...args);
  vi.resetModules();
  await import("./create-super-admin.js");
  await vi.waitFor(() => expect(disconnect).toHaveBeenCalled());
}

beforeEach(() => {
  vi.clearAllMocks();
  output = "";
  for (const m of ["log", "warn"] as const) {
    vi.spyOn(console, m).mockImplementation((s) => void (output += s));
  }
  findUnique.mockResolvedValue({ id: "sa1" });
  create.mockResolvedValue({ id: "sa2", email: "ops@example.com" });
  change.mockResolvedValue(2);
});
afterEach(() => {
  process.argv.splice(0, process.argv.length, ...argv);
  vi.restoreAllMocks();
});

describe("create-super-admin", () => {
  it("signs an existing super admin out when it changes the password", async () => {
    await run("--password=long-enough-password", "--name=Ops");
    expect(change).toHaveBeenCalledWith("sa1", { passwordHash: "new-hash", displayName: "Ops" });
    expect(output).toMatch(/2 session\(s\) ended/);
  });

  it("signs the super admin out when it turns 2FA off", async () => {
    await run("--disable-2fa");
    expect(change).toHaveBeenCalledWith(
      "sa1",
      expect.objectContaining({ totpEnabled: false, totpSecret: null, totpBackupCodes: null })
    );
    expect(output).toMatch(/2 session\(s\) ended/);
  });

  it("creates a new super admin as before", async () => {
    findUnique.mockResolvedValue(null);
    await run("--password=long-enough-password");
    expect(create).toHaveBeenCalledTimes(1);
    expect(change).not.toHaveBeenCalled();
  });
});
