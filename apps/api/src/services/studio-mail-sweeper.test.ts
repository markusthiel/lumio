import { afterEach, describe, expect, it, vi } from "vitest";

const sendDueStudioMails = vi.hoisted(() => vi.fn());
vi.mock("./notifier.js", () => ({ sendDueStudioMails }));

import {
  startStudioMailSweeper,
  stopStudioMailSweeper,
  studioMailSweepDone,
} from "./studio-mail-sweeper.js";

afterEach(() => {
  stopStudioMailSweeper();
  vi.useRealTimers();
});

describe("studioMailSweepDone", () => {
  it("lets the shutdown wait for a running sweep", async () => {
    vi.useFakeTimers();
    await studioMailSweepDone(); // nothing runs

    let finish!: () => void;
    sendDueStudioMails.mockReturnValue(new Promise<void>((r) => (finish = r)));
    startStudioMailSweeper();
    vi.advanceTimersByTime(60_000);
    stopStudioMailSweeper();
    const done = vi.fn();
    const waiting = studioMailSweepDone().then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).not.toHaveBeenCalled();
    finish();
    await waiting;
    expect(done).toHaveBeenCalled();
  });

  it("does not fail when the sweep did", async () => {
    vi.useFakeTimers();
    sendDueStudioMails.mockRejectedValue(new Error("redis"));
    startStudioMailSweeper();
    vi.advanceTimersByTime(60_000);
    await expect(studioMailSweepDone()).resolves.toBeUndefined();
  });
});
