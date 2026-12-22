import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Both steps of the super-admin login: no session if the password was
 *  changed after it was checked. */

const ADMIN = vi.hoisted(() => ({
  id: "sa1",
  email: "sa@example.com",
  displayName: "SA",
  passwordHash: "h1",
  totpEnabled: false,
}));
const createSuperAdminSession = vi.hoisted(() => vi.fn());
const verifySuperTotp = vi.hoisted(() => vi.fn());
const reserveSecondFactorAttempt = vi.hoisted(() => vi.fn());
const superAdminUpdate = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: { superAdmin: { findUnique: vi.fn(async () => ADMIN), update: superAdminUpdate } },
}));
vi.mock("../services/super-auth.js", () => ({
  SUPER_ADMIN_COOKIE: "sa",
  createSuperAdminSession,
  verifySuperAdminPassword: vi.fn().mockResolvedValue(true),
}));
vi.mock("../services/super-totp.js", () => ({ verifySuperTotp }));
vi.mock("../services/second-factor-limit.js", () => ({
  reserveSecondFactorAttempt,
  clearSecondFactorAttempts: vi.fn(),
}));
vi.mock("../services/audit.js", () => ({ logEvent }));

import { registerSuperAuthRoutes } from "./super-auth.js";

async function post(url: string, payload: object) {
  const app = Fastify();
  await app.register(cookie);
  await registerSuperAuthRoutes(app);
  const res = await app.inject({ method: "POST", url, payload });
  await app.close();
  return res;
}
const password = () => post("/super/auth/login", { email: ADMIN.email, password: "pw" });
async function code(changeInBetween = () => {}) {
  ADMIN.totpEnabled = true;
  const { challenge } = (await password()).json();
  changeInBetween();
  return post("/super/auth/login/totp", { challenge, token: "123456" });
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(ADMIN, { passwordHash: "h1", totpEnabled: false });
  createSuperAdminSession.mockResolvedValue({ token: "t" });
  verifySuperTotp.mockResolvedValue("totp");
  reserveSecondFactorAttempt.mockResolvedValue(0);
});

describe.each([
  ["password step", () => password()],
  ["code step", () => code()],
])("super login, %s", (_name, login) => {
  it("ties the session to the password that was checked", async () => {
    const res = await login();
    expect(res.statusCode).toBe(200);
    expect(res.headers["set-cookie"]).toBeDefined();
    expect(createSuperAdminSession.mock.calls[0][0].passwordHash).toBe("h1");
  });

  it("answers like a failed login when the password changed meanwhile", async () => {
    createSuperAdminSession.mockResolvedValue(null);
    const res = await login();
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe("invalid_credentials");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(superAdminUpdate).not.toHaveBeenCalled();
    expect(logEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "super.login.success" })
    );
  });
});

it("refuses the code step with a challenge for an earlier password", async () => {
  const res = await code(() => (ADMIN.passwordHash = "h2"));
  expect(res.statusCode).toBe(401);
  expect(reserveSecondFactorAttempt).not.toHaveBeenCalled();
  expect(verifySuperTotp).not.toHaveBeenCalled();
});
