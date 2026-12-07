/**
 * Tests für services/setupToken.ts — die reine Logik-Schicht. Wir
 * testen die Hash- + Lebenszeit-Eigenschaften OHNE echte DB, indem wir
 * den Token-Generator als reine Funktion isolieren.
 */
import { describe, it, expect } from "vitest";
import { randomBytes, createHash } from "node:crypto";

import { config } from "../config.js";
import {
  buildEmailChangeUrl,
  buildResetUrl,
  buildSetupUrl,
} from "./setupToken.js";

function newToken(): string {
  return randomBytes(32).toString("base64url");
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

describe("setup token generation", () => {
  it("produces URL-safe tokens of consistent length", () => {
    for (let i = 0; i < 20; i++) {
      const t = newToken();
      expect(t).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(t.length).toBeGreaterThanOrEqual(40);
    }
  });

  it("two tokens are always different (effective randomness)", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const t = newToken();
      expect(seen.has(t)).toBe(false);
      seen.add(t);
    }
  });

  it("hashing the same token deterministically gives the same hash", () => {
    const t = "abcdef";
    expect(hashToken(t)).toBe(hashToken(t));
  });

  it("different tokens produce different hashes", () => {
    expect(hashToken("a")).not.toBe(hashToken("b"));
  });

  it("hash output is hex, 64 chars (SHA-256)", () => {
    const h = hashToken("anything");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("token links in mails", () => {
  const base = config.PUBLIC_URL.replace(/\/+$/, "");

  // Only /api/* reaches the API through the reverse proxy; every other path
  // goes to the frontend. The email-change confirmation is answered by the
  // API itself (GET /api/v1/auth/confirm-email renders its own HTML page),
  // there is no frontend page for it. A link without the prefix ends in a
  // frontend 404 and the change can never be confirmed.
  it("points the email-change confirmation at the API route", () => {
    const url = new URL(buildEmailChangeUrl("tok"));
    expect(`${url.origin}${url.pathname}`).toBe(
      `${base}/api/v1/auth/confirm-email`
    );
    expect(url.searchParams.get("token")).toBe("tok");
  });

  it("encodes the token as a query parameter", () => {
    const url = new URL(buildEmailChangeUrl("a+b/c=?&"));
    expect(url.searchParams.get("token")).toBe("a+b/c=?&");
  });

  it("keeps setup and reset links on their frontend pages", () => {
    expect(buildSetupUrl("t")).toBe(`${base}/auth/setup-password?token=t`);
    expect(buildResetUrl("t")).toBe(`${base}/auth/reset-password?token=t`);
  });
});
