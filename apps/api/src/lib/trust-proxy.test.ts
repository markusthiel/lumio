import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { parseTrustProxy } from "./trust-proxy.js";

describe("parseTrustProxy (#86)", () => {
  it("keeps today's behaviour when unset", () => {
    expect(parseTrustProxy(undefined)).toBe(true);
    expect(parseTrustProxy("")).toBe(true);
    expect(parseTrustProxy("true")).toBe(true);
    expect(parseTrustProxy(" TRUE ")).toBe(true);
  });

  it("accepts false, hop counts and address lists", () => {
    expect(parseTrustProxy("false")).toBe(false);
    expect(parseTrustProxy("1")).toBe(1);
    expect(parseTrustProxy("172.16.0.0/12, 10.0.0.5")).toBe("172.16.0.0/12,10.0.0.5");
    expect(parseTrustProxy("fd00::/8,::1")).toBe("fd00::/8,::1");
  });

  it("refuses values that would trust something unintended", () => {
    expect(() => parseTrustProxy("0")).toThrow(/hop count/);
    expect(() => parseTrustProxy("yes")).toThrow(/LUMIO_API_TRUST_PROXY/);
    expect(() => parseTrustProxy("10.0.0.0/33")).toThrow();
    expect(() => parseTrustProxy("private_ranges")).toThrow();
    expect(() => parseTrustProxy(",")).toThrow();
  });

  it("makes Fastify read the visitor address only from trusted hops", async () => {
    const ipFor = async (trust: ReturnType<typeof parseTrustProxy>, remote: string) => {
      const app = Fastify({ trustProxy: trust });
      app.get("/", async (req) => ({ ip: req.ip, protocol: req.protocol }));
      const res = await app.inject({
        url: "/",
        remoteAddress: remote,
        headers: { "x-forwarded-for": "203.0.113.7", "x-forwarded-proto": "https" },
      });
      await app.close();
      return res.json() as { ip: string; protocol: string };
    };
    // Default: as before, the forwarded address and protocol count.
    expect(await ipFor(true, "172.18.0.5")).toEqual({ ip: "203.0.113.7", protocol: "https" });
    // Only the Docker network trusted: a request from there is believed …
    expect((await ipFor("172.16.0.0/12", "172.18.0.5")).ip).toBe("203.0.113.7");
    // … one from elsewhere is not.
    expect((await ipFor("172.16.0.0/12", "198.51.100.9")).ip).toBe("198.51.100.9");
  });
});
