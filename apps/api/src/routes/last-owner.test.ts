import Fastify from "fastify";
import sensible from "@fastify/sensible";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A studio always keeps at least one active owner. Three routes can take one
 * away: PATCH and DELETE /team/:userId and PATCH /super/users/:userId. Each
 * checks and writes in one transaction that first locks the tenant row, so of
 * two parallel requests the second one sees the result of the first.
 *
 * Prisma is replaced by an in-memory store. SELECT … FOR NO KEY UPDATE on the tenant
 * is a mutex that is held until the transaction ends, as in Postgres.
 */

type User = { id: string; tenantId: string; role: string; status: string; name: string; email: string };
type Where = Record<string, unknown>;

const db = vi.hoisted(() => ({
  users: [] as Record<string, unknown>[],
  /** Order of the statements inside transactions. */
  log: [] as string[],
  lock: Promise.resolve() as Promise<void>,
}));

vi.mock("../db.js", () => {
  const matches = (u: Record<string, unknown>, where: Where) =>
    Object.entries(where).every(([k, v]) =>
      v !== null && typeof v === "object" ? u[k] !== (v as { not: unknown }).not : u[k] === v
    );
  const tick = () => new Promise<void>((r) => setTimeout(r, 1));
  const client = (log: (s: string) => void) => {
    const find = async ({ where }: { where: Where }) => {
      log("read");
      await tick();
      const u = db.users.find((x) => matches(x, where));
      return u ? { ...u } : null;
    };
    return {
      user: {
        findFirst: find,
        findUnique: find,
        count: async ({ where }: { where: Where }) => {
          log("count");
          await tick();
          return db.users.filter((x) => matches(x, where)).length;
        },
        update: async ({ where, data }: { where: Where; data: Where }) => {
          log("update");
          await tick();
          return { ...Object.assign(db.users.find((x) => matches(x, where))!, data) };
        },
        delete: async ({ where }: { where: Where }) => {
          log("delete");
          await tick();
          db.users = db.users.filter((x) => !matches(x, where));
        },
      },
      gallery: { count: async () => 0 },
      session: { deleteMany: async () => ({ count: 0 }) },
      apiToken: { deleteMany: async () => ({ count: 0 }) },
      // Disabling also closes open mailed links (#188).
      passwordResetToken: { updateMany: async () => ({ count: 0 }) },
    };
  };
  return {
    prisma: {
      ...client(() => {}),
      $transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
        let release = () => {};
        const tx = {
          ...client((s) => db.log.push(s)),
          $queryRaw: async (sql: TemplateStringsArray) => {
            // Disabling locks the user row after the tenant (lockUser, #188).
            if (/FROM users WHERE id = .*FOR NO KEY UPDATE/s.test(sql.join("?"))) {
              db.log.push("lock user");
              return [];
            }
            if (!/FROM "tenants".*FOR NO KEY UPDATE/s.test(sql.join("?"))) throw new Error("unexpected SQL");
            db.log.push("lock");
            const before = db.lock;
            db.lock = new Promise<void>((r) => (release = r));
            await before;
          },
        };
        try {
          return await cb(tx);
        } finally {
          release();
        }
      },
    },
  };
});
const logEvent = vi.hoisted(() => vi.fn());
vi.mock("../services/audit.js", () => ({ logEvent }));

import { registerTeamRoutes } from "./team.js";
import { registerSuperTenantRoutes } from "./super-tenants.js";

const user = (id: string, role = "owner", status = "active"): User => ({
  id,
  tenantId: "t1",
  role,
  status,
  name: id,
  email: `${id}@example.com`,
});
const activeOwners = () =>
  db.users.filter((u) => u.role === "owner" && u.status === "active").map((u) => u.id);

async function buildApp(actor: { id: string; role: string }) {
  const app = Fastify();
  await app.register(sensible);
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { ...actor, tenantId: "t1" }, session: { id: "s1" }, isImpersonated: false };
  });
  app.decorateRequest("requireNotImpersonated", function () {});
  app.decorateRequest("requireSuperAdmin", function () {
    return { admin: { id: "sa1" } };
  });
  await registerTeamRoutes(app);
  await registerSuperTenantRoutes(app);
  await app.ready();
  return app;
}

type Call = { method: "PATCH" | "DELETE"; url: string; payload?: Record<string, unknown> };

async function run(calls: Call[], actor = { id: "actor", role: "owner" }) {
  const app = await buildApp(actor);
  const res = await Promise.all(calls.map((c) => app.inject(c)));
  await app.close();
  return res;
}

beforeEach(() => {
  db.users = [user("a"), user("b")];
  db.log = [];
  db.lock = Promise.resolve();
  logEvent.mockReset();
});

const demote = (base: string) => (id: string): Call => ({
  method: "PATCH",
  url: `${base}/${id}`,
  payload: { role: "member" },
});
const disable = (base: string) => (id: string): Call => ({
  method: "PATCH",
  url: `${base}/${id}`,
  payload: { status: "disabled" },
});
const remove = (id: string): Call => ({ method: "DELETE", url: `/team/${id}` });

describe.each([
  ["PATCH /team role", demote("/team")],
  ["PATCH /team status", disable("/team")],
  ["DELETE /team", remove],
  ["PATCH /super/users role", demote("/super/users")],
  ["PATCH /super/users status", disable("/super/users")],
] as const)("%s", (_name, call) => {
  it("keeps one owner when both are taken away at the same time", async () => {
    const res = await run([call("a"), call("b")]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([
      call("a").method === "DELETE" ? 204 : 200,
      409,
    ]);
    expect(res.find((r) => r.statusCode === 409)!.json().error).toBe("last_owner");
    expect(activeOwners()).toHaveLength(1);
  });

  it("locks the tenant before it reads, counts and writes", async () => {
    await run([call("a")]);
    expect(db.log.slice(0, 3)).toEqual(["lock", "read", "count"]);
  });

  it("refuses the last active owner and writes no audit entry", async () => {
    db.users = [user("a"), user("b", "owner", "disabled"), user("c", "admin")];
    const [res] = await run([call("a")]);
    expect(res.statusCode).toBe(409);
    expect(activeOwners()).toEqual(["a"]);
    expect(logEvent).not.toHaveBeenCalled();
  });

  it("does not count a disabled owner as the last one", async () => {
    db.users = [user("a"), user("b", "owner", "disabled")];
    const [res] = await run([call("b")]);
    expect(res.statusCode).toBeLessThan(300);
    expect(activeOwners()).toEqual(["a"]);
  });
});

it("PATCH /super/users demotes a disabled owner even without another active one", async () => {
  db.users = [user("b", "owner", "disabled")];
  const [res] = await run([demote("/super/users")("b")]);
  expect(res.statusCode).toBe(200);
});

it("an admin cannot change a user who becomes owner in the meantime", async () => {
  db.users = [user("a"), user("m", "member")];
  const app = await buildApp({ id: "actor", role: "owner" });
  const adminApp = await buildApp({ id: "adm", role: "admin" });
  const [promoted, disabled] = await Promise.all([
    app.inject({ method: "PATCH", url: "/team/m", payload: { role: "owner" } }),
    adminApp.inject({ method: "PATCH", url: "/team/m", payload: { status: "disabled" } }),
  ]);
  await app.close();
  await adminApp.close();
  expect(promoted.statusCode).toBe(200);
  expect(disabled.statusCode).toBe(403);
});
