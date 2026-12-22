import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import { rateLimitKey } from "./rate-limit-key.js";

describe("rateLimitKey", () => {
  it("keeps IPv4 addresses", () => {
    expect(rateLimitKey("203.0.113.7")).toBe("203.0.113.7");
    expect(rateLimitKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    // The same address in hexadecimal and written out.
    expect(rateLimitKey("::ffff:cb00:7107")).toBe("203.0.113.7");
    expect(rateLimitKey("0:0:0:0:0:FFFF:CB00:7107")).toBe("203.0.113.7");
  });

  it("reduces IPv6 addresses to their /64", () => {
    const key = "2001:db8:0:1::/64";
    expect(rateLimitKey("2001:db8:0:1::1")).toBe(key);
    expect(rateLimitKey("2001:db8:0:1:aaaa:bbbb:cccc:dddd")).toBe(key);
    expect(rateLimitKey("2001:0DB8:0000:0001::1")).toBe(key);
    expect(rateLimitKey("2001:db8:0:2::1")).not.toBe(key);
    expect(rateLimitKey("::1")).toBe("0:0:0:0::/64");
    expect(rateLimitKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  });

  it("returns anything else unchanged", () => {
    expect(rateLimitKey("unknown")).toBe("unknown");
  });

  it("also applies to routes with their own limit", async () => {
    const app = Fastify({ trustProxy: true });
    await app.register(rateLimit, { max: 100, keyGenerator: (req) => rateLimitKey(req.ip) });
    app.get("/", { config: { rateLimit: { max: 1 } } }, async () => "ok");
    const get = async (ip: string) =>
      (await app.inject({ url: "/", headers: { "x-forwarded-for": ip } })).statusCode;
    expect(await get("2001:db8::1")).toBe(200);
    expect(await get("2001:db8::2")).toBe(429);
    expect(await get("2001:db8:0:1::1")).toBe(200);
    await app.close();
  });
});
