import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterAll, describe, expect, it, vi } from "vitest";
import { readDockerGateway, registerRateLimit } from "./rate-limit.js";

const GATEWAY = "172.18.0.1";
const dir = mkdtempSync(join(tmpdir(), "lumio-route-"));
afterAll(() => rmSync(dir, { recursive: true }));

const HEADER =
  "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n";
const routeFile = (content: string) => {
  const file = join(dir, "route");
  writeFileSync(file, content);
  return file;
};

describe("readDockerGateway", () => {
  it("reads the default route", () => {
    const file = routeFile(
      HEADER +
        "eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n" +
        "eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n"
    );
    expect(readDockerGateway(file)).toBe(GATEWAY);
  });

  it("returns null when there is nothing usable", () => {
    expect(readDockerGateway(join(dir, "missing"))).toBeNull();
    expect(readDockerGateway(routeFile(""))).toBeNull();
    expect(readDockerGateway(routeFile("garbage\n\n"))).toBeNull();
    // A default route without a gateway (point-to-point).
    expect(
      readDockerGateway(
        routeFile(HEADER + "tun0\t00000000\t00000000\t0001\t0\t0\t0\t00000000\t0\t0\t0\n")
      )
    ).toBeNull();
  });
});

describe("registerRateLimit", () => {
  async function build(gateway: string | null) {
    const app = Fastify({ trustProxy: true });
    const warn = vi.spyOn(app.log, "warn");
    await registerRateLimit(app, gateway);
    app.get("/", async () => "ok");
    app.get("/login", { config: { rateLimit: { max: 2 } } }, async () => "ok");
    const get = (url: string, ip: string) =>
      app.inject({ url, headers: { "x-forwarded-for": ip } });
    return { app, warn, get };
  }

  it("allows the gateway address more requests, everyone else as before", async () => {
    const { app, get } = await build(GATEWAY);
    expect((await get("/", GATEWAY)).headers["x-ratelimit-limit"]).toBe("3000");
    expect((await get("/", "203.0.113.7")).headers["x-ratelimit-limit"]).toBe("300");
    await app.close();
  });

  it("keeps route limits for the gateway address and warns once", async () => {
    const { app, warn, get } = await build(GATEWAY);
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await get("/login", GATEWAY)).statusCode);
    expect(codes).toEqual([200, 200, 429, 429]);
    expect(warn).toHaveBeenCalledTimes(1);
    const text = JSON.stringify(warn.mock.calls[0]);
    for (const part of [
      GATEWAY,
      "LUMIO_TRUST_DOCKER_GATEWAY",
      "CADDY_HTTP_PORT",
      "CADDY_HTTPS_PORT",
      "not in a container",
      "docs/SELFHOSTING.md",
    ]) {
      expect(text).toContain(part);
    }
    await app.close();
  });

  it("does not warn for other addresses", async () => {
    const { app, warn, get } = await build(GATEWAY);
    for (let i = 0; i < 3; i++) await get("/login", "203.0.113.7");
    expect(warn).not.toHaveBeenCalled();
    await app.close();
  });

  it("without a known gateway every address has the normal limit", async () => {
    const { app, warn, get } = await build(null);
    expect((await get("/", GATEWAY)).headers["x-ratelimit-limit"]).toBe("300");
    for (let i = 0; i < 3; i++) await get("/login", GATEWAY);
    expect(warn).not.toHaveBeenCalled();
    await app.close();
  });

  it("counts IPv6 visitors per /64", async () => {
    const { app, get } = await build(GATEWAY);
    await get("/login", "2001:db8::1");
    await get("/login", "2001:db8::2");
    expect((await get("/login", "2001:db8::3")).statusCode).toBe(429);
    expect((await get("/login", "2001:db8:0:1::1")).statusCode).toBe(200);
    await app.close();
  });
});
