import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { connectGalleryEvents } from "./useGalleryEvents";

/**
 * A handshake the server refuses (signed out, no access) reaches the browser
 * as close code 1006, the same as an API that is restarting. Only asking the
 * API tells them apart.
 */
class FakeSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static all: FakeSocket[] = [];
  readyState = 0;
  onopen?: () => void;
  onclose?: (e: { code: number }) => void;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send() {}
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}
const sockets = () => FakeSocket.all.length;
const last = () => FakeSocket.all.at(-1)!;

let status: number | "offline";
const fetchMock = vi.fn(async () => {
  if (status === "offline") throw new TypeError("Failed to fetch");
  return new Response("{}", { status });
});

/** Refuses every attempt for the given time. */
async function refuseFor(ms: number) {
  for (let t = 0; t < ms; t += 1000) {
    if (last().readyState === 0) last().drop();
    await vi.advanceTimersByTimeAsync(1000);
  }
}

let stop: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  fetchMock.mockClear();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("window", { location: { protocol: "https:", host: "studio.example.com" } });
  stop = connectGalleryEvents("g1", () => {});
});
afterEach(() => {
  stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("connectGalleryEvents", () => {
  it.each([401, 403, 404])("stops after three refused attempts if the API says %i", async (s) => {
    status = s;
    await refuseFor(10 * 60_000);
    expect(sockets()).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each<[string, number | "offline"]>([
    ["the API is restarting", 502],
    ["the database is down", 500],
    ["the laptop has no network yet", "offline"],
  ])("keeps trying while %s and connects again", async (_n, s) => {
    last().open();
    status = s;
    last().drop();
    await refuseFor(10 * 60_000);
    const tried = sockets();
    expect(tried).toBeGreaterThan(10);
    last().open();
    last().drop();
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets()).toBeGreaterThan(tried);
  });

  it("stops when the session ended while the API was away", async () => {
    last().open();
    status = 502;
    last().drop();
    await refuseFor(60_000);
    status = 401;
    await refuseFor(5 * 60_000);
    const tried = sockets();
    await refuseFor(5 * 60_000);
    expect(sockets()).toBe(tried);
  });

  it("does not ask after a connection that worked", async () => {
    for (let i = 0; i < 5; i++) {
      last().open();
      last().drop();
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(sockets()).toBe(6);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([4401, 4404])("stops at close code %i", async (code) => {
    last().open();
    last().drop(code);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(sockets()).toBe(1);
  });

  it("does not reconnect after it was stopped during the question", async () => {
    status = 502;
    last().drop();
    await vi.advanceTimersByTimeAsync(2000);
    last().drop();
    await vi.advanceTimersByTimeAsync(3000);
    last().drop();
    stop();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(sockets()).toBe(3);
  });
});
