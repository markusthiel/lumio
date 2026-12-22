import { beforeEach, describe, expect, it, vi } from "vitest";

/** The counters that keep the checkout from being used to mail strangers in
 *  bulk. The fake runs each script to completion, like Redis does. */

const redis = vi.hoisted(() => ({
  store: new Map<string, number>(),
  mode: "ok" as "ok" | "error" | "hang",
}));
vi.mock("../queue.js", () => ({
  queueRedis: () => ({
    eval: (script: string, n: number, ...args: string[]) => {
      if (redis.mode === "error") return Promise.reject(new Error("redis down"));
      if (redis.mode === "hang") return new Promise(() => {});
      const keys = args.slice(0, n);
      if (script.includes("DECR")) {
        for (const k of keys) redis.store.set(k, (redis.store.get(k) ?? 1) - 1);
        return Promise.resolve(1);
      }
      const limits = args.slice(n, 2 * n).map(Number);
      if (keys.some((k, i) => (redis.store.get(k) ?? 0) >= limits[i])) {
        return Promise.resolve(0);
      }
      for (const k of keys) redis.store.set(k, (redis.store.get(k) ?? 0) + 1);
      return Promise.resolve(1);
    },
  }),
}));

import {
  CHECKOUT_LIMITS,
  releaseCheckout,
  reserveCheckout,
} from "./checkout-limits.js";

beforeEach(() => {
  redis.store.clear();
  redis.mode = "ok";
});

describe("reserveCheckout", () => {
  it("lets a rush of different buyers through, up to the gallery's cap", async () => {
    const results = await Promise.all(
      Array.from({ length: CHECKOUT_LIMITS.perGalleryHour + 5 }, (_, i) =>
        reserveCheckout("g1", `guest${i}@example.com`)
      )
    );
    expect(results.filter(Boolean)).toHaveLength(CHECKOUT_LIMITS.perGalleryHour);
    expect(await reserveCheckout("g2", "guest@example.com")).toBe(true);
  });

  it("counts an address across galleries and spellings", async () => {
    const spellings = ["a@example.com", " A@Example.com ", "a+1@example.com", "a+x@example.com"];
    for (let i = 0; i < CHECKOUT_LIMITS.perRecipientDay; i++) {
      expect(await reserveCheckout(`g${i}`, spellings[i % 4])).toBe(true);
    }
    expect(await reserveCheckout("g99", "a+new@example.com")).toBe(false);
    expect(await reserveCheckout("g99", "b@example.com")).toBe(true);
  });

  it("gives a reservation back and never stores the address", async () => {
    for (let i = 0; i < CHECKOUT_LIMITS.perRecipientDay; i++) {
      await reserveCheckout("g1", "a@example.com");
    }
    await releaseCheckout("g1", "a@example.com");
    expect(await reserveCheckout("g1", "a@example.com")).toBe(true);
    expect([...redis.store.keys()].join()).not.toContain("example.com");
  });

  it.each(["error", "hang"] as const)("does not close the shop when Redis is away (%s)", async (mode) => {
    vi.useFakeTimers();
    redis.mode = mode;
    const done = Promise.all([
      reserveCheckout("g1", "a@example.com"),
      releaseCheckout("g1", "a@example.com"),
    ]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await done)[0]).toBe(true);
    vi.useRealTimers();
  });
});
