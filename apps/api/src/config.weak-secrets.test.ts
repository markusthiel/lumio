import { describe, it, expect } from "vitest";
import { findWeakSecrets } from "./config.js";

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
