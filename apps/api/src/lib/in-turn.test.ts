import { describe, expect, it } from "vitest";

import { inTurn } from "./in-turn.js";

const wait = (ms = 1) => new Promise((r) => setTimeout(r, ms));

describe("inTurn", () => {
  it("runs calls with the same key one after the other, others at once", async () => {
    const log: string[] = [];
    const run = (key: string, name: string) =>
      inTurn(key, async () => {
        log.push(`${name}+`);
        await wait();
        log.push(`${name}-`);
        return name;
      });
    expect(await Promise.all([run("a", "1"), run("a", "2"), run("b", "3")])).toEqual([
      "1", "2", "3",
    ]);
    expect(log.indexOf("2+")).toBeGreaterThan(log.indexOf("1-"));
    expect(log.indexOf("3+")).toBeLessThan(log.indexOf("1-"));
  });

  it("goes on after a failure", async () => {
    const bad = inTurn("a", async () => {
      throw new Error("no");
    });
    const good = inTurn("a", async () => 1);
    await expect(bad).rejects.toThrow("no");
    expect(await good).toBe(1);
  });
});
