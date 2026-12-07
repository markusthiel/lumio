import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import { describe, expect, it, vi } from "vitest";

// The visitor check is not what this test is about: every request ends
// with 401 right after the rate limiter has counted it.
vi.mock("./galleries.js", () => ({ loadVisitor: async () => null }));

import { HLS_RATE_LIMIT, registerHlsRoutes } from "./hls.js";

const GLOBAL_MAX = 300;
const SEGMENT = "/g/wedding/files/00000000-0000-0000-0000-000000000001/hls/v1/seg_001.ts";

async function buildApp() {
  const app = Fastify();
  // Same global settings as server.ts.
  await app.register(rateLimit, {
    max: GLOBAL_MAX,
    timeWindow: "1 minute",
    skipOnError: true,
  });
  await registerHlsRoutes(app);
  app.get("/other", async () => ({ ok: true }));
  await app.ready();
  return app;
}

async function hit(app: Awaited<ReturnType<typeof buildApp>>, url: string, n: number) {
  const statuses: number[] = [];
  for (let i = 0; i < n; i++) {
    statuses.push((await app.inject({ method: "GET", url })).statusCode);
  }
  return statuses;
}

describe("HLS rate limit", () => {
  it("is higher than the global limit", () => {
    expect(HLS_RATE_LIMIT.max).toBeGreaterThan(GLOBAL_MAX);
  });

  it("lets a player go past the global limit", async () => {
    const app = await buildApp();
    const statuses = await hit(app, SEGMENT, GLOBAL_MAX + 50);
    expect(statuses).not.toContain(429);
    // ...while the same client is still limited elsewhere.
    const other = await hit(app, "/other", GLOBAL_MAX + 1);
    expect(other.at(-1)).toBe(429);
    await app.close();
  });

  it("is still bounded", async () => {
    const app = await buildApp();
    const statuses = await hit(app, SEGMENT, HLS_RATE_LIMIT.max + 1);
    expect(statuses.slice(0, HLS_RATE_LIMIT.max)).not.toContain(429);
    expect(statuses.at(-1)).toBe(429);
    await app.close();
  });
});
