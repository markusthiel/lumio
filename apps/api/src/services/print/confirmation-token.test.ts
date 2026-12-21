import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  confirmationTokenMatches,
  hashConfirmationToken,
  newConfirmationToken,
} from "./confirmation-token.js";

describe("newConfirmationToken", () => {
  it("returns a URL-safe token with at least 128 bits and its sha256 hash", () => {
    const { token, hash } = newConfirmationToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    // base64url: 6 bits per character
    expect(token.length * 6).toBeGreaterThanOrEqual(128);
    expect(hash).toBe(createHash("sha256").update(token).digest("hex"));
  });

  it("returns a different token every time", () => {
    const seen = new Set(Array.from({ length: 50 }, () => newConfirmationToken().token));
    expect(seen.size).toBe(50);
  });
});

describe("confirmationTokenMatches", () => {
  const { token, hash } = newConfirmationToken();

  it("accepts the token the hash was made from", () => {
    expect(confirmationTokenMatches(token, hash)).toBe(true);
  });

  it("rejects another token", () => {
    expect(confirmationTokenMatches(newConfirmationToken().token, hash)).toBe(false);
  });

  it("rejects a missing, empty or non-string token", () => {
    expect(confirmationTokenMatches(undefined, hash)).toBe(false);
    expect(confirmationTokenMatches("", hash)).toBe(false);
    expect(confirmationTokenMatches(["a", "b"], hash)).toBe(false);
  });

  it("rejects everything when no hash is stored", () => {
    expect(confirmationTokenMatches(token, null)).toBe(false);
    expect(confirmationTokenMatches(token, "")).toBe(false);
  });

  it("does not accept the stored hash itself as the token", () => {
    expect(confirmationTokenMatches(hash, hash)).toBe(false);
  });

  it("hashConfirmationToken is plain sha256 hex", () => {
    expect(hashConfirmationToken("abc")).toBe(
      createHash("sha256").update("abc").digest("hex")
    );
  });
});
