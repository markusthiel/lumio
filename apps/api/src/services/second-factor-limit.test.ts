import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const redis = vi.hoisted(() => ({
  eval: vi.fn(),
  del: vi.fn(),
  on: vi.fn(),
}));
vi.mock("ioredis", () => ({
  default: class {
    eval = redis.eval;
    del = redis.del;
    on = redis.on;
  },
}));

import {
  clearSecondFactorAttempts,
  reserveSecondFactorAttempt,
} from "./second-factor-limit.js";

beforeEach(() => {
  redis.eval.mockReset();
  redis.del.mockReset().mockResolvedValue(2);
});

describe("with Redis", () => {
  it("counts per scope and account in one atomic script", async () => {
    redis.eval.mockResolvedValue(0);
    expect(await reserveSecondFactorAttempt("user-login", "u1")).toBe(0);
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(redis.eval.mock.calls[0].slice(1, 4)).toEqual([
      2,
      "lumio:2fa:count:user-login:u1",
      "lumio:2fa:lock:user-login:u1",
    ]);
  });

  it("returns the remaining wait in whole seconds, rounded up", async () => {
    redis.eval.mockResolvedValue(29_001);
    expect(await reserveSecondFactorAttempt("user-login", "u1")).toBe(30);
  });

  it("clears count and lock after a success", async () => {
    await clearSecondFactorAttempts("super-login", "s1");
    expect(redis.del).toHaveBeenCalledWith(
      "lumio:2fa:count:super-login:s1",
      "lumio:2fa:lock:super-login:s1"
    );
  });
});

describe("while Redis is unreachable", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    redis.eval.mockRejectedValue(new Error("Command timed out"));
    redis.del.mockRejectedValue(new Error("Command timed out"));
  });
  afterEach(() => vi.useRealTimers());

  const reserve = (id: string) => reserveSecondFactorAttempt("user-login", id);

  it("still limits, with a growing wait that never becomes permanent", async () => {
    for (let i = 0; i < 5; i++) expect(await reserve("m1")).toBe(0);
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      const wait = await reserve("m1");
      waits.push(wait);
      vi.advanceTimersByTime(wait * 1000);
      expect(await reserve("m1")).toBe(0);
    }
    expect(waits).toEqual([30, 60, 120, 240, 480, 900, 900, 900]);
  });

  it("lets only the free attempts through when they arrive together", async () => {
    const res = await Promise.all(Array.from({ length: 50 }, () => reserve("m2")));
    expect(res.filter((w) => w === 0)).toHaveLength(5);
  });

  it("keeps accounts and scopes apart", async () => {
    for (let i = 0; i < 6; i++) await reserve("m3");
    expect(await reserve("m3")).toBeGreaterThan(0);
    expect(await reserve("m4")).toBe(0);
    expect(await reserveSecondFactorAttempt("user-disable", "m3")).toBe(0);
  });

  it("starts over after a success", async () => {
    for (let i = 0; i < 4; i++) await reserve("m5");
    await clearSecondFactorAttempts("user-login", "m5");
    for (let i = 0; i < 5; i++) expect(await reserve("m5")).toBe(0);
    expect(await reserve("m5")).toBe(30);
  });
});
