import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { RequestOptions } from "node:https";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which addresses an outgoing request to a studio's URL may reach, and that
 * the connection uses exactly the addresses that were checked. The address
 * list is shared with the worker (tests/test_net_guard.py), so the two rules
 * cannot drift apart.
 */

const lookup = vi.hoisted(() => vi.fn());
const request = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("node:https", () => ({ request }));

import {
  BlockedTargetError,
  isBlockedIp,
  requestPublicHttps,
  resolvePublicHttpsUrl,
} from "./ssrf-guard.js";

const vectors = JSON.parse(
  readFileSync(
    new URL("../../../worker/tests/fixtures/outbound_addresses.json", import.meta.url),
    "utf8"
  )
) as { allowed: string[]; blocked: string[] };

/** Answers the next https.request() with this status and records its options. */
function answer(status: number) {
  const seen: { url?: URL; options?: RequestOptions; body?: unknown } = {};
  request.mockImplementation(
    (url: URL, options: RequestOptions, onResponse: (res: unknown) => void) => {
      seen.url = url;
      seen.options = options;
      const req = new EventEmitter() as EventEmitter & { end: (b?: unknown) => void };
      req.end = (body) => {
        seen.body = body;
        onResponse({ statusCode: status, destroy: vi.fn() });
      };
      return req;
    }
  );
  return seen;
}

beforeEach(() => {
  lookup.mockReset();
  request.mockReset();
});

describe("isBlockedIp", () => {
  it.each(vectors.allowed)("allows %s", (ip) => {
    expect(isBlockedIp(ip)).toBe(false);
  });
  it.each(vectors.blocked)("blocks %s", (ip) => {
    expect(isBlockedIp(ip)).toBe(true);
  });
});

describe("resolvePublicHttpsUrl", () => {
  it.each([
    "http://hooks.example.com/",
    "https://localhost/",
    "https://127.0.0.1/",
    "https://0x7f.1/",
    "https://[::1]/",
    "https://[::ffff:100.64.0.1]/",
    "https://user:pw@hooks.example.com/",
    "nonsense",
  ])("refuses %s without a lookup", async (url) => {
    await expect(resolvePublicHttpsUrl(url)).rejects.toBeInstanceOf(BlockedTargetError);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("accepts public IP literals, IPv6 included", async () => {
    expect((await resolvePublicHttpsUrl("https://8.8.8.8/x")).addresses).toEqual([
      { address: "8.8.8.8", family: 4 },
    ]);
    expect((await resolvePublicHttpsUrl("https://[2606:4700::1111]/x")).addresses).toEqual([
      { address: "2606:4700::1111", family: 6 },
    ]);
  });

  it("refuses a host as soon as one of its addresses is not public", async () => {
    lookup.mockResolvedValue([
      { address: "8.8.8.8", family: 4 },
      { address: "100.64.0.1", family: 4 },
    ]);
    await expect(resolvePublicHttpsUrl("https://hooks.example.com/")).rejects.toBeInstanceOf(
      BlockedTargetError
    );
  });

  it("gives the same answer for unknown and for internal hosts", async () => {
    lookup.mockRejectedValueOnce(new Error("getaddrinfo ENOTFOUND nowhere"));
    const unknown = await resolvePublicHttpsUrl("https://nowhere/").catch((e: Error) => e);
    lookup.mockResolvedValueOnce([{ address: "172.18.0.2", family: 4 }]);
    const internal = await resolvePublicHttpsUrl("https://postgres/").catch((e: Error) => e);
    expect(unknown).toBeInstanceOf(BlockedTargetError);
    expect((unknown as Error).message).toBe((internal as Error).message);
  });

  it("accepts an address the caller names explicitly", async () => {
    lookup.mockResolvedValue([{ address: "192.168.1.10", family: 4 }]);
    const target = await resolvePublicHttpsUrl("https://photos.example.com/", {
      alsoAllow: "192.168.1.10",
    });
    expect(target.addresses).toHaveLength(1);
  });
});

describe("requestPublicHttps", () => {
  it("connects to the checked addresses, without a second lookup", async () => {
    const checked = [
      { address: "8.8.8.8", family: 4 },
      { address: "2606:4700::1111", family: 6 },
    ];
    lookup.mockResolvedValueOnce(checked);
    const seen = answer(204);

    const status = await requestPublicHttps("https://hooks.example.com:8443/x?y=1", {
      method: "POST",
      headers: { "X-Test": "1" },
      body: "{}",
      timeoutMs: 1000,
    });

    expect(status).toBe(204);
    expect(lookup).toHaveBeenCalledTimes(1);
    // The URL keeps the host name: Node takes Host and the TLS name from it.
    expect(seen.url?.href).toBe("https://hooks.example.com:8443/x?y=1");
    expect(seen.options?.servername).toBeUndefined();
    // A pooled connection could belong to an earlier check.
    expect(seen.options?.agent).toBe(false);
    expect(seen.body).toBe("{}");

    const pinned = seen.options!.lookup!;
    const all = vi.fn();
    pinned("hooks.example.com", { all: true }, all);
    expect(all).toHaveBeenCalledWith(null, checked);
    const one = vi.fn();
    pinned("hooks.example.com", {}, one);
    expect(one).toHaveBeenCalledWith(null, "8.8.8.8", 4);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("returns a redirect as it is instead of following it", async () => {
    lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
    answer(302);
    await expect(
      requestPublicHttps("https://hooks.example.com/", { method: "POST", timeoutMs: 1000 })
    ).resolves.toBe(302);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not open a connection to a blocked target", async () => {
    lookup.mockResolvedValue([{ address: "240.0.0.1", family: 4 }]);
    await expect(
      requestPublicHttps("https://hooks.example.com/", { method: "POST", timeoutMs: 1000 })
    ).rejects.toBeInstanceOf(BlockedTargetError);
    expect(request).not.toHaveBeenCalled();
  });
});
