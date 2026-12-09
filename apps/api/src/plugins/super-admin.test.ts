import { describe, it, expect, vi, beforeEach } from "vitest";
import Fastify from "fastify";
import cookie from "@fastify/cookie";

// Pflicht-2FA-Sperre (#85): ohne zweiten Faktor nur noch me/logout/Setup.
const state = vi.hoisted(() => ({ required: true, totpEnabled: false }));

vi.mock("../config.js", () => ({
  config: {
    get SUPER_ADMIN_REQUIRE_2FA() {
      return state.required;
    },
  },
}));

vi.mock("../services/super-auth.js", () => ({
  SUPER_ADMIN_COOKIE: "lumio_super_session",
  lookupSuperAdminSession: async (token: string) =>
    token === "valid"
      ? {
          admin: { id: "a1", totpEnabled: state.totpEnabled },
          session: { id: "s1" },
        }
      : null,
}));

const { default: superAdminPlugin } = await import("./super-admin.js");

async function build() {
  const app = Fastify();
  await app.register(cookie);
  await app.register(superAdminPlugin);
  await app.register(
    async (scope) => {
      scope.get("/super/tenants", async () => ({ ok: true }));
      scope.get("/super/tenants/:id", async () => ({ ok: true }));
      scope.get("/super/auth/me", async () => ({ ok: true }));
      scope.post("/super/auth/totp/setup", async () => ({ ok: true }));
      scope.post("/super/auth/totp/disable", async () => ({ ok: true }));
      scope.get("/instance", async () => ({ ok: true }));
    },
    { prefix: "/api/v1" }
  );
  return app;
}

const cookies = { lumio_super_session: "valid" };

describe("super-admin 2FA gate", () => {
  beforeEach(() => {
    state.required = true;
    state.totpEnabled = false;
  });

  it("blocks other super endpoints until 2FA is set up", async () => {
    const app = await build();
    for (const url of ["/api/v1/super/tenants", "/api/v1/super/tenants/x", "/api/v1//super/tenants"]) {
      const res = await app.inject({ method: "GET", url, cookies });
      expect([403, 404]).toContain(res.statusCode);
      expect(res.statusCode).not.toBe(200);
    }
    const res = await app.inject({ method: "POST", url: "/api/v1/super/auth/totp/disable", cookies });
    expect(res.statusCode).toBe(403);
  });

  it("allows me and setup", async () => {
    const app = await build();
    expect((await app.inject({ method: "GET", url: "/api/v1/super/auth/me", cookies })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/v1/super/auth/totp/setup", cookies })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/v1/instance", cookies })).statusCode).toBe(200);
  });

  it("lets everything through once 2FA is on, or when not required", async () => {
    state.totpEnabled = true;
    let app = await build();
    expect((await app.inject({ method: "GET", url: "/api/v1/super/tenants", cookies })).statusCode).toBe(200);
    state.totpEnabled = false;
    state.required = false;
    app = await build();
    expect((await app.inject({ method: "GET", url: "/api/v1/super/tenants", cookies })).statusCode).toBe(200);
  });
});
