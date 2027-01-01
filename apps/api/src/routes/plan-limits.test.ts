import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * SaaS plan limits on every path that adds a counted item: galleries (new or
 * back from the archive, studio and plug-in), team members, brandings and
 * watermarks. Start plan: 5 galleries, 1 team member, no branding, no
 * watermark.
 */

type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({
  billing: true,
  plan: "start",
  galleries: [] as Record<string, unknown>[],
  users: [] as Record<string, unknown>[],
  brandings: [] as Record<string, unknown>[],
  templates: [] as Record<string, unknown>[],
  /** Order of what happens inside transactions. */
  log: [] as string[],
  queue: Promise.resolve() as Promise<unknown>,
  /** Transactions open right now, and the most there were. Each of them holds
   *  a database connection, also while it waits for the lock. */
  open: 0,
  maxOpen: 0,
}));

vi.mock("../config.js", async (original) => {
  const { config } = await original<typeof import("../config.js")>();
  return {
    config: new Proxy(config, {
      get: (t, k) =>
        k === "BILLING_ENABLED" ? db.billing : Reflect.get(t, k),
    }),
  };
});
vi.mock("../db.js", () => {
  const tick = () => new Promise((r) => setTimeout(r, 1));
  const table = (rows: () => Row[]) => ({
    create: async ({ data }: { data: Row }) => {
      await tick();
      const row = { id: `new${rows().length}`, status: "draft", ...data };
      rows().push(row);
      return row;
    },
    update: async ({ where, data }: { where: { id: string }; data: Row }) => {
      await tick();
      const row = rows().find((r) => r.id === where.id)!;
      return Object.assign(row, data, { _count: { files: 0 } });
    },
    findFirst: async ({ where }: { where: Row }) => {
      const row = rows().find((r) => r.id === where.id);
      return row ? { ...row } : null;
    },
    findUnique: async ({ where }: { where: Row }) => {
      const row = rows().find((r) => r.id === where.id);
      return row ? { ...row } : null;
    },
    count: async () => {
      const n = rows().length;
      await tick();
      return n;
    },
  });
  const prisma: Row = {
    gallery: {
      ...table(() => db.galleries),
      groupBy: async () => {
        const by = new Map<unknown, number>();
        for (const g of db.galleries) by.set(g.status, (by.get(g.status) ?? 0) + 1);
        await tick();
        return [...by].map(([status, n]) => ({ status, _count: { _all: n } }));
      },
    },
    user: table(() => db.users),
    branding: table(() => db.brandings),
    galleryTemplate: table(() => db.templates),
    file: { findMany: async () => [] },
    tenant: {
      findUnique: async () => ({ id: "t1", name: "Studio", status: "active" }),
    },
    billingSubscription: {
      findUnique: async () => ({ status: "active", plan: { slug: db.plan } }),
    },
    $queryRaw: async () => [],
    $executeRaw: async (sql: TemplateStringsArray) => {
      db.log.push(sql.join("?").includes("pg_advisory_xact_lock") ? "lock" : "sql");
    },
  };
  // One after the other, as the lock makes them. What happens outside a
  // transaction is not held back.
  prisma.$transaction = (fn: (tx: unknown) => Promise<unknown>) => {
    db.maxOpen = Math.max(db.maxOpen, ++db.open);
    const run = db.queue.then(() => fn(prisma)).finally(() => db.open--);
    db.queue = run.catch(() => undefined);
    return run;
  };
  return { prisma };
});
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/webhooks.js", () => ({ publishEvent: vi.fn() }));
vi.mock("../services/events.js", () => ({ publish: vi.fn() }));
vi.mock("../services/queue.js", () => ({
  enqueue: vi.fn().mockResolvedValue(undefined),
  Queues: {},
}));
vi.mock("../services/mail.js", () => ({
  sendMail: vi.fn(),
  tmplOwnerSetup: () => ({}),
}));
vi.mock("../services/mail-i18n.js", async (original) => ({
  ...(await original<typeof import("../services/mail-i18n.js")>()),
  userMailLocale: vi.fn().mockResolvedValue("en"),
}));
vi.mock("../services/outbound-mail-gate.js", () => ({
  canSendExternalMail: vi.fn().mockResolvedValue(true),
  CHECKOUT_REQUIRED_ERROR: {},
}));
vi.mock("../services/setupToken.js", () => ({
  createSetupToken: vi.fn().mockResolvedValue({ token: "x" }),
  buildSetupUrl: () => "https://lumio.example/setup",
}));

import { registerBrandingRoutes } from "./brandings.js";
import { registerGalleryRoutes } from "./galleries.js";
import { registerPluginRoutes } from "./plugin.js";
import { registerTeamRoutes } from "./team.js";
import { registerTemplateRoutes } from "./templates.js";

async function buildApp() {
  const app = Fastify();
  const session = { user: { id: "u1", role: "owner", name: "Max", email: "m@example.test" } };
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("session", null);
  app.addHook("onRequest", async (req) => {
    (req as unknown as Row).session = session;
  });
  app.decorateRequest("requireAuth", () => session as never);
  app.decorateRequest("requireNotImpersonated", () => undefined);
  await registerGalleryRoutes(app);
  await registerPluginRoutes(app);
  await registerTeamRoutes(app);
  await registerBrandingRoutes(app);
  await registerTemplateRoutes(app);
  await app.ready();
  return app;
}
type Method = "POST" | "PATCH";
const send = async (method: Method, url: string, payload: object) =>
  (await buildApp()).inject({ method, url, payload });

const gallery = (id: string, over: Row = {}): Row => ({
  id,
  tenantId: "t1",
  slug: id,
  title: id,
  status: "live",
  watermarkEnabled: false,
  downloadEnabled: true,
  downloadOriginalsEnabled: true,
  downloadWebEnabled: true,
  ...over,
});
const active = () => db.galleries.filter((g) => g.status !== "archived").length;
const fill = (n: number) => {
  db.galleries = Array.from({ length: n }, (_, i) => gallery(`g${i}`));
};

beforeEach(() => {
  Object.assign(db, {
    billing: true,
    plan: "start",
    users: [{ id: "u1" }],
    brandings: [],
    templates: [],
    log: [],
    queue: Promise.resolve(),
    maxOpen: 0,
  });
  fill(0);
});

const CREATE = [
  ["studio", "/galleries"],
  ["plug-in", "/plugin/galleries"],
] as const;
const CHANGE = [
  ["studio", "/galleries/old"],
  ["plug-in", "/plugin/galleries/old"],
] as const;

describe.each(CREATE)("new gallery (%s)", (_name, url) => {
  it("is refused at the limit", async () => {
    fill(5);
    const res = await send("POST", url, { title: "x" });
    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({
      error: "active_galleries_limit",
      current: 5,
      limit: 5,
    });
    expect(active()).toBe(5);
  });

  it("does not pass the limit with requests at the same time", async () => {
    fill(4);
    const app = await buildApp();
    const res = await Promise.all(
      Array.from({ length: 6 }, () =>
        app.inject({ method: "POST", url, payload: { title: "x" } })
      )
    );
    expect(res.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(active()).toBe(5);
    expect(db.log[0]).toBe("lock");
  });

  it("is not limited without billing", async () => {
    db.billing = false;
    fill(50);
    expect((await send("POST", url, { title: "x" })).statusCode).toBe(201);
    expect(db.log).toEqual([]);
  });
});

describe.each(CHANGE)("gallery back from the archive (%s)", (_name, url) => {
  it.each(["draft", "live"])("is refused at the limit (%s)", async (status) => {
    fill(5);
    db.galleries.push(gallery("old", { status: "archived" }));
    const res = await send("PATCH", url, { status });
    expect(res.statusCode).toBe(402);
    expect(res.json().error).toBe("active_galleries_limit");
    expect(active()).toBe(5);
  });

  it("works below the limit and without billing", async () => {
    fill(4);
    db.galleries.push(gallery("old", { status: "archived" }));
    expect((await send("PATCH", url, { status: "live" })).statusCode).toBe(200);
    db.billing = false;
    fill(50);
    db.galleries.push(gallery("old", { status: "archived" }));
    expect((await send("PATCH", url, { status: "live" })).statusCode).toBe(200);
  });

  it("leaves a studio above the limit its active galleries", async () => {
    fill(8);
    db.galleries.push(gallery("old", { status: "draft" }));
    expect((await send("PATCH", url, { status: "live" })).statusCode).toBe(200);
    expect((await send("PATCH", url, { title: "new" })).statusCode).toBe(200);
    expect((await send("PATCH", url, { status: "archived" })).statusCode).toBe(200);
  });
});

describe("team members", () => {
  const invite = { email: "new@example.test", name: "New", role: "member" };

  it("are limited, also with invites at the same time", async () => {
    db.plan = "studio";
    db.users = [{ id: "u1" }, { id: "u2" }];
    const app = await buildApp();
    const res = await Promise.all(
      [1, 2, 3].map((n) =>
        app.inject({
          method: "POST",
          url: "/team",
          payload: { ...invite, email: `n${n}@example.test` },
        })
      )
    );
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 402, 402]);
    expect(res.find((r) => r.statusCode === 402)!.json().error).toBe(
      "feature_requires_plan"
    );
    expect(db.users).toHaveLength(3);
  });

  it("are not limited without billing", async () => {
    db.billing = false;
    expect((await send("POST", "/team", invite)).statusCode).toBe(201);
  });
});

describe("brandings", () => {
  it("do not pass the limit with requests at the same time", async () => {
    db.plan = "studio";
    const app = await buildApp();
    const res = await Promise.all(
      [1, 2, 3].map((n) =>
        app.inject({ method: "POST", url: "/brandings", payload: { name: `b${n}` } })
      )
    );
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 402, 402]);
    // The burst of one studio must not take every connection.
    expect(db.maxOpen).toBe(1);
  });
});

describe("watermarks", () => {
  const T = "11111111-1111-4111-8111-111111111111";
  const on = { watermarkEnabled: true };
  const seed = (watermarkEnabled: boolean) => {
    db.galleries = [gallery("old", { watermarkEnabled })];
    db.templates = [{ ...gallery(T), mode: "collaboration", watermarkEnabled }];
  };
  const turnOn: [string, Method, string, object][] = [
    ["new gallery", "POST", "/galleries", { title: "x", ...on }],
    ["gallery", "PATCH", "/galleries/old", on],
    ["new template", "POST", "/templates", { name: "x", ...on }],
    ["template", "PATCH", `/templates/${T}`, on],
  ];

  it.each(turnOn)("need the plan: %s", async (_name, method, url, payload) => {
    seed(false);
    const refused = await send(method, url, payload);
    expect(refused.statusCode).toBe(402);
    expect(refused.json()).toMatchObject({
      error: "feature_requires_plan",
      minPlan: "studio",
    });
    db.plan = "studio";
    expect((await send(method, url, payload)).statusCode).toBeLessThan(300);
  });

  it.each(turnOn)("are free without billing: %s", async (_name, method, url, payload) => {
    seed(false);
    db.billing = false;
    expect((await send(method, url, payload)).statusCode).toBeLessThan(300);
  });

  it("need the plan when they come from a template", async () => {
    seed(true);
    const payload = { title: "x", templateId: T };
    expect((await send("POST", "/galleries", payload)).statusCode).toBe(402);
    const off = { ...payload, watermarkEnabled: false };
    expect((await send("POST", "/galleries", off)).statusCode).toBe(201);
  });

  it("stay where they are already on", async () => {
    seed(true);
    for (const url of ["/galleries/old", `/templates/${T}`]) {
      expect((await send("PATCH", url, on)).statusCode).toBe(200);
    }
  });
});
