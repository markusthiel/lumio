import Fastify from "fastify";
import sensible from "@fastify/sensible";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Removing a passkey takes away a second factor, like turning TOTP off, so
 * a session alone is not enough. The current password is asked for, not a
 * second factor: with only a passkey set up, a session could enrol a new
 * factor of its own and confirm with that.
 */

const deleteCredential = vi.hoisted(() => vi.fn());
const verifyPassword = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: { user: { findUnique: vi.fn(async () => ({ passwordHash: "hash" })) } },
}));
vi.mock("../services/auth.js", () => ({ verifyPassword }));
vi.mock("../services/webauthn.js", () => ({ deleteCredential }));
vi.mock("../services/audit.js", () => ({ logEvent }));
vi.mock("../services/mail.js", () => ({}));
vi.mock("../services/notifier.js", () => ({}));
vi.mock("../services/stripe-client.js", () => ({}));
vi.mock("../services/storage.js", () => ({}));
vi.mock("../services/branding.js", () => ({}));
vi.mock("../services/totp.js", () => ({}));

import { registerAuthRoutes } from "./auth.js";
import { ZodError } from "zod";

async function remove(payload?: object) {
  const app = Fastify();
  await app.register(sensible);
  // Same as the error handler in server.ts.
  app.setErrorHandler((err, _req, reply) =>
    reply.status(err instanceof ZodError ? 400 : 500).send({})
  );
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireNotImpersonated", () => ({ user: { id: "u1" } }));
  await registerAuthRoutes(app);
  const res = await app.inject({ method: "DELETE", url: "/auth/webauthn/c1", payload });
  await app.close();
  return res;
}

describe("DELETE /auth/webauthn/:id", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    deleteCredential.mockResolvedValue(true);
  });

  it("refuses without the current password", async () => {
    expect((await remove()).statusCode).toBe(400);
    expect((await remove({})).statusCode).toBe(400);
    expect(deleteCredential).not.toHaveBeenCalled();
  });

  it("refuses a wrong password", async () => {
    verifyPassword.mockResolvedValue(false);
    const res = await remove({ currentPassword: "nope" });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe("wrong_current_password");
    expect(deleteCredential).not.toHaveBeenCalled();
  });

  it("removes the passkey with the correct password", async () => {
    verifyPassword.mockResolvedValue(true);
    const res = await remove({ currentPassword: "right" });
    expect(res.statusCode).toBe(200);
    expect(verifyPassword).toHaveBeenCalledWith("hash", "right");
    expect(deleteCredential).toHaveBeenCalledWith("u1", "c1");
  });
});
