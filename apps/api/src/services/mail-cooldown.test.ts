import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Studio mails about one visitor: the first at once, the rest of a burst
 * together when the cooldown ends. The fake runs the scripts the way
 * Redis does: one after the other, each to completion.
 */

const redis = vi.hoisted(() => ({
  cooldown: new Map<string, number>(),
  pending: new Map<string, string[]>(),
  due: new Map<string, number>(),
  mode: "ok" as "ok" | "hang",
}));
vi.mock("./queue.js", () => ({
  queueRedis: () => ({
    zrangebyscore: async (_k: string, _min: string, max: number) =>
      [...redis.due].filter(([, at]) => at <= max).map(([m]) => m),
    eval: (script: string, _n: number, cooldown: string, pending: string, _due: string, ...argv: string[]) => {
      if (redis.mode === "hang") return new Promise(() => {});
      const now = Date.now();
      if (script.includes("LRANGE")) {
        const [member, nowMs, lease] = argv;
        if ((redis.due.get(member) ?? Infinity) > Number(nowMs)) return Promise.resolve(null);
        redis.due.set(member, Number(lease));
        return Promise.resolve([...(redis.pending.get(pending) ?? [])]);
      }
      if (script.includes("LTRIM")) {
        const [member, lease, sent, nowMs, windowMs] = argv;
        if (redis.due.get(member) !== Number(lease)) return Promise.resolve(0);
        const left = (redis.pending.get(pending) ?? []).slice(Number(sent));
        redis.cooldown.set(cooldown, now + Number(windowMs));
        if (left.length) {
          redis.pending.set(pending, left);
          redis.due.set(member, Number(nowMs) + Number(windowMs));
        } else {
          redis.pending.delete(pending);
          redis.due.delete(member);
        }
        return Promise.resolve(1);
      }
      const [member, id, nowMs, windowMs] = argv;
      const until = redis.cooldown.get(cooldown) ?? 0;
      if (!redis.pending.has(pending) && until <= now) {
        redis.cooldown.set(cooldown, now + Number(windowMs));
        return Promise.resolve(1);
      }
      redis.pending.set(pending, [...(redis.pending.get(pending) ?? []), id]);
      if (!redis.due.has(member)) redis.due.set(member, Math.max(until, Number(nowMs)));
      return Promise.resolve(0);
    },
  }),
}));

import {
  claimDueMails,
  MAIL_LEASE_MS,
  MAIL_COOLDOWN_MS,
  mayMailNow,
} from "./mail-cooldown.js";

const claimAll = async () => {
  const all = [];
  for await (const mail of claimDueMails()) all.push(mail);
  return all;
};

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  redis.cooldown.clear();
  redis.pending.clear();
  redis.due.clear();
  redis.mode = "ok";
});

describe("mail cooldown", () => {
  it("mails the first event at once and hands out the rest together", async () => {
    expect(await mayMailNow("comment", "a1", "c1")).toBe(true);
    expect(await mayMailNow("comment", "a1", "c2")).toBe(false);
    expect(await mayMailNow("comment", "a1", "c3")).toBe(false);
    expect(await claimAll()).toEqual([]);

    vi.advanceTimersByTime(MAIL_COOLDOWN_MS);
    // Before the bundle is out, a new event joins it instead of overtaking.
    expect(await mayMailNow("comment", "a1", "c4")).toBe(false);
    expect(await claimAll()).toEqual([
      { kind: "comment", accessId: "a1", ids: ["c2", "c3", "c4"] },
    ]);
    expect(await claimAll()).toEqual([]);
  });

  it("starts a new cooldown with every bundle", async () => {
    await mayMailNow("comment", "a1", "c1");
    await mayMailNow("comment", "a1", "c2");
    vi.advanceTimersByTime(MAIL_COOLDOWN_MS);
    await claimAll();
    expect(await mayMailNow("comment", "a1", "c3")).toBe(false);
    vi.advanceTimersByTime(MAIL_COOLDOWN_MS);
    expect(await claimAll()).toHaveLength(1);
    vi.advanceTimersByTime(MAIL_COOLDOWN_MS);
    expect(await mayMailNow("comment", "a1", "c4")).toBe(true);
  });

  it("keeps links, and comments and selections, apart", async () => {
    expect(await mayMailNow("comment", "a1", "c1")).toBe(true);
    expect(await mayMailNow("comment", "a2", "c2")).toBe(true);
    expect(await mayMailNow("selection", "a1", "a1")).toBe(true);
  });

  const twoWaiting = async () => {
    for (const id of ["c1", "c2", "c3"]) await mayMailNow("comment", "a1", id);
    vi.advanceTimersByTime(MAIL_COOLDOWN_MS);
  };
  const BUNDLE = { kind: "comment", accessId: "a1", ids: ["c2", "c3"] };

  it("hands a bundle out again when the process stopped before it was sent", async () => {
    await twoWaiting();
    // Never asked for the next one, as after a crash.
    expect((await claimDueMails().next()).value).toEqual(BUNDLE);
    expect(await claimAll()).toEqual([]);
    vi.advanceTimersByTime(MAIL_LEASE_MS);
    expect(await claimAll()).toEqual([BUNDLE]);
  });

  it("keeps what comes in while a bundle is being sent for the next one", async () => {
    await twoWaiting();
    for await (const mail of claimDueMails()) {
      expect(mail).toEqual(BUNDLE);
      expect(await mayMailNow("comment", "a1", "c4")).toBe(false);
    }
    expect(await claimAll()).toEqual([]);
    vi.advanceTimersByTime(MAIL_COOLDOWN_MS);
    expect(await claimAll()).toEqual([{ ...BUNDLE, ids: ["c4"] }]);
  });

  it("does not repeat a bundle whose mail threw", async () => {
    await twoWaiting();
    await expect(
      (async () => {
        for await (const _ of claimDueMails()) throw new Error("smtp");
      })()
    ).rejects.toThrow("smtp");
    vi.advanceTimersByTime(MAIL_LEASE_MS);
    expect(await claimAll()).toEqual([]);
  });

  it("leaves a bundle alone that another node took over after the lease", async () => {
    await twoWaiting();
    const slow = claimDueMails();
    await slow.next();
    vi.advanceTimersByTime(MAIL_LEASE_MS);
    const other = claimDueMails();
    await other.next();
    await slow.next(); // finishes too late
    vi.advanceTimersByTime(MAIL_LEASE_MS);
    // The other node stopped as well: still not lost.
    expect(await claimAll()).toEqual([BUNDLE]);
  });

  it("mails at once when Redis is away", async () => {
    redis.mode = "hang";
    const answer = mayMailNow("comment", "a1", "c1");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await answer).toBe(true);
  });
});
