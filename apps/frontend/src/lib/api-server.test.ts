import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The visitor's request as the reverse proxy hands it to the frontend.
let visitor: Record<string, string> = {};
vi.mock("next/headers", () => ({ headers: async () => new Headers(visitor) }));

// Next's data cache, reduced to what matters here: same key, same entry; a
// function that throws leaves no entry.
const cacheKeys: string[] = [];
const cached = new Map<string, unknown>();
vi.mock("next/cache", () => ({
  unstable_cache:
    (fn: (...args: unknown[]) => Promise<unknown>, keyParts: string[]) =>
    async (...args: unknown[]) => {
      const key = JSON.stringify([keyParts, args]);
      cacheKeys.push(key);
      if (!cached.has(key)) cached.set(key, await fn(...args));
      return cached.get(key);
    },
}));

let server: Server;
let status = 200;
const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
let api: typeof import("./api-server");

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    res.statusCode = status;
    res.end(JSON.stringify({ gallery: { title: "T" } }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  process.env.INTERNAL_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  api = await import("./api-server");
});

afterAll(() => {
  server.close();
});

beforeEach(() => {
  seen.length = 0;
  cacheKeys.length = 0;
  cached.clear();
  status = 200;
  visitor = { host: "studio.example.com", "x-forwarded-for": "203.0.113.7" };
});

describe("server-side API calls carry the visitor's address", () => {
  it.each([
    ["start page", () => api.fetchStartPage()],
    ["landing page", () => api.fetchPublicPage("a")],
    ["gallery", () => api.fetchPublicGallery("a")],
  ])("%s", async (_name, call) => {
    await call();
    expect(seen).toHaveLength(1);
    expect(seen[0].headers["x-forwarded-for"]).toBe("203.0.113.7");
  });

  it("passes the header on unchanged and adds nothing when it is missing", async () => {
    visitor["x-forwarded-for"] = "198.51.100.7, 203.0.113.7";
    await api.fetchStartPage();
    expect(seen[0].headers["x-forwarded-for"]).toBe("198.51.100.7, 203.0.113.7");

    delete visitor["x-forwarded-for"];
    await api.fetchStartPage();
    expect(seen[1].headers).not.toHaveProperty("x-forwarded-for");
  });
});

describe("gallery metadata cache", () => {
  it("is shared by all visitors of a gallery", async () => {
    await api.fetchPublicGallery("a");
    visitor["x-forwarded-for"] = "203.0.113.8";
    expect(await api.fetchPublicGallery("a")).toEqual({ gallery: { title: "T" } });
    expect(seen).toHaveLength(1);
    expect(cacheKeys[1]).toBe(cacheKeys[0]);

    await api.fetchPublicGallery("b");
    expect(seen.map((r) => r.url)).toEqual(["/api/v1/g/a", "/api/v1/g/b"]);
  });

  it("does not keep a failed answer", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    status = 429;
    expect(await api.fetchPublicGallery("a")).toBeNull();
    status = 200;
    visitor["x-forwarded-for"] = "203.0.113.8";
    expect(await api.fetchPublicGallery("a")).not.toBeNull();
  });
});
