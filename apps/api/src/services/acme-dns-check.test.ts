import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Older versions gave every installation the database role acme_dns with a
 * password from the public repository. The API says so in its log at start
 * as long as that password works, and never fails because of the check.
 */

const h = vi.hoisted(() => ({
  roles: vi.fn(),
  login: vi.fn(),
  disconnect: vi.fn(),
  options: [] as Array<{ datasourceUrl: string; log: unknown[] }>,
  warn: vi.fn(),
  debug: vi.fn(),
}));
vi.mock("../db.js", () => ({ prisma: { $queryRaw: h.roles } }));
vi.mock("../logger.js", () => ({ logger: { warn: h.warn, debug: h.debug } }));
vi.mock("../config.js", () => ({
  config: { DATABASE_URL: "postgres://lumio:app-pw@postgres:5432/lumio?schema=public&sslmode=prefer" },
}));
vi.mock("@prisma/client", () => ({
  PrismaClient: class {
    $connect = h.login;
    $disconnect = h.disconnect;
    constructor(options: { datasourceUrl: string; log: unknown[] }) {
      h.options.push(options);
    }
  },
}));

import { warnIfPublishedAcmeDnsPassword } from "./acme-dns-check.js";

describe("warnIfPublishedAcmeDnsPassword", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    h.options.length = 0;
    h.roles.mockResolvedValue([{ found: 1 }]);
    h.disconnect.mockResolvedValue(undefined);
  });

  it("does not try to log in when the role does not exist", async () => {
    h.roles.mockResolvedValue([]);
    await warnIfPublishedAcmeDnsPassword();
    expect(h.options).toHaveLength(0);
    expect(h.warn).not.toHaveBeenCalled();
  });

  it("warns and names the docs, not the password", async () => {
    h.login.mockResolvedValue(undefined);
    await warnIfPublishedAcmeDnsPassword();
    expect(h.warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(h.warn.mock.calls);
    expect(logged).toContain("docs/WILDCARD.md");
    expect(logged).not.toContain("acme_dns_local_pw");
    expect(logged).not.toContain("app-pw");
    expect(h.disconnect).toHaveBeenCalled();
  });

  it("makes one attempt with a short timeout as that role", async () => {
    h.login.mockResolvedValue(undefined);
    await warnIfPublishedAcmeDnsPassword();
    expect(h.login).toHaveBeenCalledTimes(1);
    const url = new URL(h.options[0].datasourceUrl);
    expect(url.username).toBe("acme_dns");
    expect(url.host).toBe("postgres:5432");
    expect(url.pathname).toBe("/acme_dns");
    expect(url.searchParams.get("connect_timeout")).toBe("5");
    expect(url.searchParams.get("connection_limit")).toBe("1");
    expect(url.searchParams.get("sslmode")).toBe("prefer");
    // Prisma would otherwise print a refused login as an error.
    expect(h.options[0].log).toEqual([]);
  });

  it("stays quiet when the password was changed", async () => {
    h.login.mockRejectedValue(Object.assign(new Error("denied"), { errorCode: "P1000" }));
    await warnIfPublishedAcmeDnsPassword();
    expect(h.warn).not.toHaveBeenCalled();
  });

  it("warns when only the role is left, without its database", async () => {
    h.login.mockRejectedValue(Object.assign(new Error("no db"), { errorCode: "P1003" }));
    await warnIfPublishedAcmeDnsPassword();
    expect(h.warn).toHaveBeenCalledTimes(1);
  });

  it("never throws", async () => {
    h.roles.mockRejectedValue(new Error("db gone"));
    await expect(warnIfPublishedAcmeDnsPassword()).resolves.toBeUndefined();
    h.roles.mockResolvedValue([{ found: 1 }]);
    h.disconnect.mockRejectedValue(new Error("x"));
    await expect(warnIfPublishedAcmeDnsPassword()).resolves.toBeUndefined();
  });
});
