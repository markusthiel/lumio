import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /auth/tokens: a super admin impersonating a user must not be able to
 * mint a long-lived API token for that user. The token would outlive the
 * one-hour impersonation session.
 */

const createApiToken = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());

vi.mock("../services/apiToken.js", () => ({
  createApiToken,
  listApiTokens: vi.fn().mockResolvedValue([]),
  revokeApiToken: vi.fn().mockResolvedValue(true),
}));
vi.mock("../services/audit.js", () => ({ logEvent }));

import { registerTokenRoutes } from "./tokens.js";

async function buildApp(isImpersonated: boolean) {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: "u1", tenantId: "t1", role: "owner" }, isImpersonated };
  });
  await registerTokenRoutes(app);
  await app.ready();
  return app;
}

describe("POST /auth/tokens", () => {
  beforeEach(() => {
    createApiToken.mockReset().mockResolvedValue({
      plaintext: "lumio_x",
      record: { id: "tok1", name: "Lightroom", createdAt: new Date(0) },
    });
    logEvent.mockReset().mockResolvedValue(undefined);
  });

  it("creates a token for a normal session", async () => {
    const app = await buildApp(false);
    const res = await app.inject({
      method: "POST",
      url: "/auth/tokens",
      payload: { name: "Lightroom" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().token).toBe("lumio_x");
    expect(createApiToken).toHaveBeenCalledOnce();
    await app.close();
  });

  it("refuses with 403 while impersonating and creates nothing", async () => {
    const app = await buildApp(true);
    const res = await app.inject({
      method: "POST",
      url: "/auth/tokens",
      payload: { name: "Lightroom" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "impersonation_not_allowed" });
    expect(createApiToken).not.toHaveBeenCalled();
    expect(logEvent).not.toHaveBeenCalled();
    await app.close();
  });
});
