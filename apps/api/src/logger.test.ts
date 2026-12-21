import Fastify from "fastify";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";

import { loggerOptions, requestLogSerializer } from "./logger.js";

/**
 * Query strings can carry secrets (print order confirmation tokens, setup,
 * reset and e-mail confirmation tokens, unsubscribe tokens), so the request
 * log keeps the path only (#134).
 */
describe("request log", () => {
  it("logs the path without the query string", async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const app = Fastify({ logger: { ...loggerOptions, level: "info", stream } });
    app.get("/g/:slug/print-shop/order/:n", async () => ({ ok: true }));
    await app.ready();
    await app.inject({
      method: "GET",
      url: "/g/demo/print-shop/order/LP-1?token=very-secret-token",
    });
    await app.close();

    const all = lines.join("");
    expect(all).not.toContain("very-secret-token");
    const incoming = lines.map((l) => JSON.parse(l)).find((l) => l.req);
    expect(incoming.req.url).toBe("/g/demo/print-shop/order/LP-1");
    expect(incoming.req.method).toBe("GET");
  });

  it("keeps a URL without a query string as it is", () => {
    expect(
      requestLogSerializer({ method: "GET", url: "/a/b", hostname: "h", ip: "1.2.3.4" })
    ).toMatchObject({ method: "GET", url: "/a/b", hostname: "h", remoteAddress: "1.2.3.4" });
  });

  it("drops the query string, also an empty one", () => {
    expect(requestLogSerializer({ method: "GET", url: "/a?" }).url).toBe("/a");
    expect(requestLogSerializer({ method: "GET", url: "/a?x=1&token=t" }).url).toBe("/a");
  });
});
