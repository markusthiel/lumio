import { describe, it, expect, vi, beforeEach } from "vitest";

const cfg: { SIGNUP_BLOCKED_EMAIL_DOMAINS?: string } = {};
vi.mock("../config.js", () => ({ config: cfg }));

const { isDisposableEmail } = await import("./disposable-email.js");

describe("isDisposableEmail", () => {
  beforeEach(() => {
    cfg.SIGNUP_BLOCKED_EMAIL_DOMAINS = undefined;
  });

  it("blocks domains from the community list", () => {
    expect(isDisposableEmail("x@mailinator.com")).toBe(true);
  });

  it("blocks own extra domains", () => {
    expect(isDisposableEmail("qa-main@terminatormail.com")).toBe(true);
  });

  it("is case-insensitive and blocks subdomains", () => {
    expect(isDisposableEmail("X@Sub.MAILINATOR.com")).toBe(true);
  });

  it("allows regular providers", () => {
    for (const e of ["a@gmail.com", "a@web.de", "a@gmx.de", "a@t-online.de", "a@outlook.com", "a@icloud.com"]) {
      expect(isDisposableEmail(e)).toBe(false);
    }
  });

  it("does not block a domain just because it ends like a blocked one", () => {
    expect(isDisposableEmail("a@fotomailinator-studio.de")).toBe(false);
  });

  it("honours SIGNUP_BLOCKED_EMAIL_DOMAINS", () => {
    expect(isDisposableEmail("a@example-trash.io")).toBe(false);
    cfg.SIGNUP_BLOCKED_EMAIL_DOMAINS = " @Example-Trash.io , other.dev";
    expect(isDisposableEmail("a@example-trash.io")).toBe(true);
    expect(isDisposableEmail("a@other.dev")).toBe(true);
  });
});
