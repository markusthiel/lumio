import { describe, it, expect } from "vitest";
import { checkBootSecrets, findWeakSecrets } from "./config.js";

/**
 * Production boot guard: values that still look like the publicly known
 * placeholders from .env.example must be reported, so the API refuses to
 * start with them.
 */
const strong = {
  JWT_SECRET: "Zq3vX9pL2mN8rT5wY1aB4cD7eF0gH6jK",
  SESSION_SECRET: "Pp7sQ2uV5xZ8bC1dE4fG7hJ0kL3mN6oQ",
  S3_ACCESS_KEY: "3f9a1c7e5b2d8f4a6c0e9b1d",
  S3_SECRET_KEY: "Rk2Wm9Tq4Xv7Zb1Nc5Hd8Jf3Lg6Ps0Ya",
};

describe("findWeakSecrets", () => {
  it("reports nothing when all secrets are strong", () => {
    expect(findWeakSecrets(strong)).toEqual([]);
  });

  it("still reports placeholder JWT_SECRET and SESSION_SECRET", () => {
    expect(
      findWeakSecrets({
        ...strong,
        JWT_SECRET: "CHANGEME_random_string",
        SESSION_SECRET: "your-session-secret",
      })
    ).toEqual(["JWT_SECRET", "SESSION_SECRET"]);
  });

  it("reports the S3 placeholders shipped in .env.example", () => {
    expect(
      findWeakSecrets({
        ...strong,
        S3_ACCESS_KEY: "CHANGEME_random_string",
        S3_SECRET_KEY: "CHANGEME_random_string",
      })
    ).toEqual(["S3_ACCESS_KEY", "S3_SECRET_KEY"]);
  });

  it("applies the same placeholder rule to the S3 keys", () => {
    expect(
      findWeakSecrets({ ...strong, S3_ACCESS_KEY: "your_access_key" })
    ).toEqual(["S3_ACCESS_KEY"]);
    expect(
      findWeakSecrets({ ...strong, S3_SECRET_KEY: "placeholder" })
    ).toEqual(["S3_SECRET_KEY"]);
  });

  it("does not report real S3 keys from an external provider", () => {
    expect(
      findWeakSecrets({
        ...strong,
        S3_ACCESS_KEY: "AKIAIOSFODNN7EXAMPLE",
        S3_SECRET_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      })
    ).toEqual([]);
  });

  it("does not report unset or empty values", () => {
    expect(
      findWeakSecrets({
        JWT_SECRET: strong.JWT_SECRET,
        SESSION_SECRET: strong.SESSION_SECRET,
        S3_SECRET_KEY: "",
      })
    ).toEqual([]);
  });
});

/**
 * ALLOW_PLACEHOLDER_S3_KEYS lets an existing installation start until its
 * storage keys are changed. It must never cover the signing secrets.
 */
describe("checkBootSecrets", () => {
  const s3Placeholders = {
    ...strong,
    S3_ACCESS_KEY: "CHANGEME_random_string",
    S3_SECRET_KEY: "CHANGEME_random_string",
  };

  it("passes silently with strong secrets, with or without the override", () => {
    expect(checkBootSecrets(strong, false)).toEqual({ ok: true });
    expect(checkBootSecrets(strong, true)).toEqual({ ok: true });
  });

  it("refuses placeholder S3 keys and explains the way out", () => {
    const r = checkBootSecrets(s3Placeholders, false);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("Refusing to start");
    expect(r.message).toContain("S3_ACCESS_KEY, S3_SECRET_KEY");
    expect(r.message).toContain("stored files are kept");
    expect(r.message).toContain(
      "docker compose up -d --force-recreate minio minio_init api worker"
    );
    expect(r.message).toContain("ALLOW_PLACEHOLDER_S3_KEYS=true");
    expect(r.message).toContain("docker compose up -d api");
    expect(r.message).toContain("docs/OPERATIONS.md");
  });

  it("starts with placeholder S3 keys when allowed, but warns", () => {
    const r = checkBootSecrets(s3Placeholders, true);
    expect(r.ok).toBe(true);
    expect(r.message).toContain("WARNING");
    expect(r.message).toContain("S3_ACCESS_KEY, S3_SECRET_KEY");
    expect(r.message).toContain("docs/OPERATIONS.md");
  });

  it("never lets the override cover JWT_SECRET or SESSION_SECRET", () => {
    for (const key of ["JWT_SECRET", "SESSION_SECRET"] as const) {
      const r = checkBootSecrets(
        { ...s3Placeholders, [key]: "CHANGEME_random_string" },
        true
      );
      expect(r.ok).toBe(false);
      expect(r.message).toContain(`detected: ${key}.`);
    }
  });

  it("does not offer the override when only a signing secret is weak", () => {
    const r = checkBootSecrets(
      { ...strong, JWT_SECRET: "CHANGEME_random_string" },
      false
    );
    expect(r.ok).toBe(false);
    expect(r.message).not.toContain("ALLOW_PLACEHOLDER_S3_KEYS");
    expect(r.message).not.toContain("stored files");
  });

  it("never prints a secret value", () => {
    for (const allow of [false, true]) {
      const r = checkBootSecrets(s3Placeholders, allow);
      expect(r.message).not.toContain("CHANGEME_random_string");
    }
  });
});
