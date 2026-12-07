import { afterEach, describe, expect, it, vi } from "vitest";

import { gracefulShutdown, type ShutdownOptions } from "./graceful-shutdown.js";

function setup(overrides: Partial<ShutdownOptions> = {}) {
  const calls: string[] = [];
  const opts: ShutdownOptions = {
    signal: "SIGTERM",
    server: {
      close: async () => {
        calls.push("server.close");
      },
    },
    stopTimers: () => calls.push("stopTimers"),
    closeConnections: [
      async () => calls.push("queue.close"),
      async () => calls.push("prisma.disconnect"),
    ],
    timeoutMs: 1000,
    log: { info: () => {}, warn: () => {} },
    exit: (code) => calls.push(`exit(${code})`),
    ...overrides,
  };
  return { calls, opts };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("gracefulShutdown", () => {
  it("closes the server before releasing Redis and Postgres", async () => {
    const { calls, opts } = setup();
    await gracefulShutdown(opts);
    expect(calls).toEqual([
      "stopTimers",
      "server.close",
      "queue.close",
      "prisma.disconnect",
      "exit(0)",
    ]);
  });

  it("waits for in-flight requests before disconnecting", async () => {
    let finishRequest!: () => void;
    const inFlight = new Promise<void>((resolve) => (finishRequest = resolve));
    const { calls, opts } = setup({
      server: {
        close: async () => {
          await inFlight;
          calls.push("server.close");
        },
      },
    });
    const done = gracefulShutdown(opts);
    await Promise.resolve();
    expect(calls).toEqual(["stopTimers"]);
    finishRequest();
    await done;
    expect(calls).toEqual([
      "stopTimers",
      "server.close",
      "queue.close",
      "prisma.disconnect",
      "exit(0)",
    ]);
  });

  it("still releases connections and exits 0 when a step fails", async () => {
    const { calls, opts } = setup({
      server: {
        close: async () => {
          throw new Error("close failed");
        },
      },
      closeConnections: [
        async () => {
          throw new Error("redis gone");
        },
        async () => calls.push("prisma.disconnect"),
      ],
    });
    await gracefulShutdown(opts);
    expect(calls).toEqual(["stopTimers", "prisma.disconnect", "exit(0)"]);
  });

  it("works when the signal arrives before the server was built", async () => {
    const { calls, opts } = setup({ server: null });
    await gracefulShutdown(opts);
    expect(calls).toEqual([
      "stopTimers",
      "queue.close",
      "prisma.disconnect",
      "exit(0)",
    ]);
  });

  it("exits with 1 when a request never finishes", async () => {
    vi.useFakeTimers();
    const { calls, opts } = setup({
      server: { close: () => new Promise(() => {}) },
      timeoutMs: 25_000,
    });
    void gracefulShutdown(opts);
    await vi.advanceTimersByTimeAsync(24_999);
    expect(calls).toEqual(["stopTimers"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(["stopTimers", "exit(1)"]);
  });
});
