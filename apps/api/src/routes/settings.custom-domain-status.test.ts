import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GET /settings/custom-domain/status asks the entered domain over https
 * whether its certificate works. The domain is the studio's own input, so
 * the same address rule applies as for webhooks; the server's own address
 * (LUMIO_PUBLIC_IP) is accepted even if it is a private one.
 */

const requestPublicHttps = vi.hoisted(() => vi.fn());
const resolve4 = vi.hoisted(() => vi.fn());
const resolveCname = vi.hoisted(() => vi.fn());
const env = vi.hoisted(() => ({ publicIp: undefined as string | undefined }));
vi.mock("../lib/ssrf-guard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/ssrf-guard.js")>()),
  requestPublicHttps,
}));
vi.mock("node:dns", () => ({ promises: { resolve4, resolveCname } }));
vi.mock("../db.js", () => ({
  prisma: {
    tenant: {
      findUnique: vi.fn(async () => ({ customDomain: "photos.example.com" })),
    },
  },
}));
vi.mock("../services/storage.js", () => ({ presignPut: vi.fn(), deleteObject: vi.fn() }));
vi.mock("../config.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../config.js")>();
  return {
    config: {
      ...orig.config,
      get LUMIO_PUBLIC_IP() {
        return env.publicIp;
      },
    },
  };
});

import { registerSettingsRoutes } from "./settings.js";

async function status() {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", (() => ({ user: { id: "u1" } })) as never);
  await registerSettingsRoutes(app);
  return (await app.inject({ url: "/settings/custom-domain/status" })).json();
}

describe("custom domain status", () => {
  beforeEach(() => {
    requestPublicHttps.mockReset();
    env.publicIp = "192.168.1.10";
    resolve4.mockResolvedValue(["192.168.1.10"]);
    resolveCname.mockReset().mockResolvedValue(["www.example.net"]);
  });

  it("shows public addresses and the server's own one", async () => {
    requestPublicHttps.mockResolvedValue(200);
    expect((await status()).dns).toEqual({
      resolved: ["192.168.1.10"],
      cname: "www.example.net",
      correct: true,
    });
    resolve4.mockResolvedValue(["8.8.8.8", "10.0.0.7"]);
    expect((await status()).dns).toEqual({
      resolved: ["8.8.8.8"],
      cname: "www.example.net",
      correct: false,
    });
  });

  it("answers the same for an internal and an unknown host", async () => {
    env.publicIp = undefined;
    resolve4.mockResolvedValue(["172.18.0.2"]);
    const internal = await status();
    resolve4.mockRejectedValue(new Error("queryA ENOTFOUND photos.example.com"));
    const unknown = await status();
    expect(internal).toEqual(unknown);
    expect(internal.dns).toEqual({ resolved: [], cname: null, correct: false });
    expect(internal.tls).toEqual({ status: "no_dns", detail: null });
    expect(requestPublicHttps).not.toHaveBeenCalled();
    expect(resolveCname).not.toHaveBeenCalled();
  });

  it("asks through the address guard and accepts the server's own address", async () => {
    requestPublicHttps.mockResolvedValue(200);
    expect((await status()).tls).toEqual({ status: "valid", detail: null });
    expect(requestPublicHttps).toHaveBeenCalledWith("https://photos.example.com/health", {
      method: "HEAD",
      timeoutMs: 5000,
      alsoAllow: "192.168.1.10",
    });
  });

  it("does not return why a connection failed", async () => {
    requestPublicHttps.mockRejectedValue(new Error("connect ECONNREFUSED 172.18.0.2:443"));
    expect((await status()).tls).toEqual({ status: "pending", detail: null });
  });

  it("still names a certificate problem", async () => {
    requestPublicHttps.mockRejectedValue(new Error("self-signed certificate"));
    expect((await status()).tls).toEqual({
      status: "invalid",
      detail: "self-signed certificate",
    });
  });
});
