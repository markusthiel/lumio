import Fastify from "fastify";
import fp from "fastify-plugin";
import { beforeEach, describe, expect, it, vi } from "vitest";

const prisma = vi.hoisted(() => ({
  event: { create: vi.fn(), findFirst: vi.fn() },
  gallery: { findUnique: vi.fn() },
  uploadLink: { findUnique: vi.fn() },
}));
const loadVisitor = vi.hoisted(() => vi.fn());
vi.mock("../db.js", () => ({ prisma }));
vi.mock("../routes/galleries.js", () => ({ loadVisitor }));

import { logEvent } from "../services/audit.js";
import auditPlugin from "./audit.js";

const G = "11111111-1111-1111-1111-111111111111";

async function request(
  method: "POST" | "PUT" | "PATCH",
  route: string,
  url: string,
  opts: {
    session?: { impersonatedBy?: string; token?: boolean } | null;
    body?: object;
    handler?: () => Promise<unknown>;
    status?: number;
  } = {}
) {
  const app = Fastify();
  const session =
    opts.session === null
      ? null
      : {
          user: { id: "u1", tenantId: "t1" },
          session: {
            impersonatedBySuperAdminId: opts.session?.impersonatedBy ?? null,
            tokenHash: opts.session?.token ? "" : "hash",
          },
        };
  await app.register(
    fp(
      async (a) => {
        a.decorateRequest("session", null);
        a.addHook("preHandler", async (req) => {
          req.session = session as never;
        });
      },
      { name: "lumio-auth" }
    )
  );
  await app.register(
    fp(async (a) => void a.decorateRequest("superAdmin", null), { name: "lumio-super-admin" })
  );
  await app.register(auditPlugin);
  await app.register(
    async (api) => {
      api.route({
        method,
        url: route,
        handler: async (_req, reply) => {
          const result = (await opts.handler?.()) ?? { ok: true };
          return reply.status(opts.status ?? 200).send(result);
        },
      });
    },
    { prefix: "/api/v1" }
  );
  await app.inject({ method, url: `/api/v1${url}`, payload: opts.body ?? {} });
  await new Promise((r) => setTimeout(r, 10));
  await app.close();
}

const written = () => prisma.event.create.mock.calls.map((c) => c[0].data);

describe("audit plugin", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    prisma.event.findFirst.mockResolvedValue(null);
  });

  it("logs a request whose route does not, without the values", async () => {
    await request("PUT", "/galleries/:id/password", `/galleries/${G}/password`, {
      body: { password: "geheim" },
    });
    expect(written()).toHaveLength(1);
    expect(written()[0]).toMatchObject({
      tenantId: "t1",
      actorType: "user",
      actorId: "u1",
      action: "gallery.password_set",
      targetType: "gallery",
      targetId: G,
      payload: { fields: ["password"] },
    });
    expect(JSON.stringify(written())).not.toContain("geheim");
  });

  it("does not log twice if the handler logged", async () => {
    await request("PATCH", "/settings", "/settings", {
      handler: () => logEvent({ tenantId: "t1", actorType: "user", actorId: "u1", action: "x.y" }),
    });
    expect(written().map((e) => e.action)).toEqual(["x.y"]);
  });

  it("does not log what failed or nobody was signed in for", async () => {
    await request("PATCH", "/settings", "/settings", { status: 400 });
    await request("PATCH", "/settings", "/settings", { session: null });
    expect(written()).toEqual([]);
  });

  it("says when a super admin or a token acted for the user", async () => {
    const handler = () => logEvent({ tenantId: "t1", actorType: "user", action: "x.y" });
    await request("PATCH", "/settings", "/settings", { session: { impersonatedBy: "sa1" }, handler });
    await request("PATCH", "/settings", "/settings", { session: { token: true } });
    expect(written()[0].payload).toEqual({ impersonatedBy: "sa1" });
    expect(written()[1].payload).toMatchObject({ via: "api_token" });
  });

  it("logs a visitor for the gallery's studio", async () => {
    loadVisitor.mockResolvedValue({ galleryId: G, accessId: "a1" });
    prisma.gallery.findUnique.mockResolvedValue({ tenantId: "t2" });
    await request("POST", "/g/:slug/download/picked", "/g/x/download/picked", {
      session: null,
      body: { fileIds: ["1", "2"] },
    });
    expect(written()[0]).toMatchObject({
      tenantId: "t2",
      actorType: "access",
      actorId: "a1",
      action: "gallery.download",
      targetId: G,
      ipAddress: null,
      payload: { count: 2 },
    });
    expect(written()[0].payload).not.toHaveProperty("fields");
  });

  it("stores no names of folders, which may be those of clients", async () => {
    await request("POST", "/folders", "/folders", { body: { name: "Hochzeit Meier" } });
    await request("POST", "/templates", "/templates", { body: { name: "Standard" } });
    expect(written().map((e) => e.payload)).toEqual([
      { fields: ["name"] },
      { fields: ["name"], name: "Standard" },
    ]);
  });

  it("logs what happens per file only once in a while", async () => {
    const body = { galleryId: G, files: [{}, {}] };
    await request("POST", "/uploads/init", "/uploads/init", { body });
    expect(written()[0]).toMatchObject({ action: "file.upload", targetId: G });
    expect(written()[0].payload).not.toHaveProperty("count");
    prisma.event.findFirst.mockResolvedValue({ id: "e1" });
    await request("POST", "/uploads/init", "/uploads/init", { body });
    expect(written()).toHaveLength(1);
  });
});
