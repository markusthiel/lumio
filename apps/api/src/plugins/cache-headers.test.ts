import Fastify from "fastify";
import { describe, expect, it } from "vitest";

import { registerCacheDefault } from "./cache-headers.js";

/**
 * API responses depend on the session, the visitor cookie or the host, so a
 * shared cache in front of Lumio must not store one unless the route says so.
 */
async function buildApp() {
  const app = Fastify();
  await app.register(
    async (api) => {
      registerCacheDefault(api);
      api.get("/json", async () => ({ ok: true }));
      api.get("/redirect", async (_req, reply) => reply.redirect("https://s3.example.com/x"));
      api.get("/fails", async () => {
        throw new Error("boom");
      });
      api.get("/own", async (_req, reply) => {
        reply.header("Cache-Control", "private, max-age=120");
        return { ok: true };
      });
    },
    { prefix: "/api/v1" }
  );
  app.get("/health", async () => ({ ok: true }));
  return app;
}

describe("registerCacheDefault", () => {
  it.each(["json", "redirect", "fails"])("keeps /%s out of every cache", async (path) => {
    const app = await buildApp();
    const res = await app.inject({ url: `/api/v1/${path}` });
    expect(res.headers["cache-control"]).toBe("private, no-store");
    await app.close();
  });

  it("leaves a route's own header alone", async () => {
    const app = await buildApp();
    const res = await app.inject({ url: "/api/v1/own" });
    expect(res.headers["cache-control"]).toBe("private, max-age=120");
    await app.close();
  });

  it("does not reach outside its scope", async () => {
    const app = await buildApp();
    expect((await app.inject({ url: "/health" })).headers["cache-control"]).toBeUndefined();
    await app.close();
  });
});
