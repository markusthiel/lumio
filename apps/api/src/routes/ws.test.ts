import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";

import cookie from "@fastify/cookie";
import sensible from "@fastify/sensible";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

/**
 * The live channel of a gallery carries comments, selections and upload
 * names. Whoever loses access (logout, account disabled, studio suspended,
 * gallery no longer shared) must stop receiving them, not only fail to
 * connect again.
 */
const db = vi.hoisted(() => ({
  down: false,
  sessions: {} as Record<string, { userStatus: string; tenantStatus: string; role: string }>,
  sharedWith: new Set<string>(),
  sessionReads: 0,
}));

const G1 = "11111111-1111-4111-8111-111111111111";
const G2 = "22222222-2222-4222-8222-222222222222";
const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

vi.mock("../db.js", () => ({
  prisma: {
    session: {
      findUnique: async ({ where }: { where: { tokenHash: string } }) => {
        db.sessionReads += 1;
        if (db.down) throw new Error("database is down");
        const token = Object.keys(db.sessions).find((t) => sha256(t) === where.tokenHash);
        if (!token) return null;
        const s = db.sessions[token]!;
        return {
          id: `s-${token}`,
          expiresAt: new Date(Date.now() + 60_000),
          impersonatedBySuperAdminId: null,
          user: {
            id: `u-${token}`,
            tenantId: "t1",
            role: s.role,
            status: s.userStatus,
            tenant: { status: s.tenantStatus },
          },
        };
      },
    },
    gallery: {
      findFirst: async ({
        where,
      }: {
        where: { id: string; tenantId: string; OR?: Array<{ ownerId?: string }> };
      }) => {
        if (db.down) throw new Error("database is down");
        // Like Postgres: the id column takes UUIDs only.
        if (!/^[0-9a-f-]{36}$/.test(where.id)) throw new Error("invalid uuid");
        if (where.id !== G1 || where.tenantId !== "t1") return null;
        const user = where.OR?.[0]?.ownerId;
        return !where.OR || db.sharedWith.has(user!) ? { id: G1 } : null;
      },
    },
    tenant: { findUnique: async () => null, findFirst: async () => null },
  },
}));
vi.mock("../bootstrap.js", () => ({ getDefaultTenantId: async () => "" }));
vi.mock("ioredis", () => {
  class Redis {
    on() {}
    async subscribe() {}
    async unsubscribe() {}
    async publish() {}
  }
  return { Redis, default: Redis };
});

import authPlugin from "../plugins/auth.js";
import { publish } from "../services/events.js";
import { registerWsRoutes } from "./ws.js";

const CHECK_MS = 40;
let app: FastifyInstance;
const clients: WebSocket[] = [];
const failures: unknown[] = [];

async function start(graceMs = 60_000) {
  app = Fastify();
  // The one in server.ts logs everything it gets as an error.
  app.setErrorHandler((err, _req, reply) => {
    failures.push(err);
    return reply.status(err.statusCode ?? 500).send({ error: err.name });
  });
  await app.register(sensible);
  await app.register(cookie);
  await app.register(authPlugin);
  await registerWsRoutes(app, { checkEveryMs: CHECK_MS, graceMs });
  await app.listen({ port: 0, host: "127.0.0.1" });
}

/** Connects; resolves with the socket or the HTTP status it was refused with. */
function connect(token: string | null, gallery = G1) {
  const { port } = app.server.address() as AddressInfo;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/galleries/${gallery}`, {
    headers: token ? { cookie: `lumio_session=${token}` } : {},
  });
  clients.push(ws);
  const messages: Array<{ type: string }> = [];
  ws.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
  const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
  return new Promise<{ ws: WebSocket; messages: typeof messages; closed: Promise<number>; refused?: number }>(
    (resolve) => {
      ws.on("open", () => resolve({ ws, messages, closed }));
      ws.on("unexpected-response", (_req, res) => {
        ws.on("error", () => {});
        ws.terminate();
        resolve({ ws, messages, closed, refused: res.statusCode });
      });
    }
  );
}

const comment = {
  type: "comment.posted" as const,
  fileId: "f1",
  commentId: "c1",
  authorLabel: "A",
  body: "hi",
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  failures.length = 0;
  db.down = false;
  db.sessionReads = 0;
  db.sharedWith = new Set(["u-editor"]);
  db.sessions = {
    owner: { userStatus: "active", tenantStatus: "active", role: "owner" },
    editor: { userStatus: "active", tenantStatus: "active", role: "member" },
    stranger: { userStatus: "active", tenantStatus: "active", role: "member" },
  };
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.terminate();
  await app.close();
});

describe("connecting", () => {
  it("answers 401 or 404 instead of opening a socket", async () => {
    await start();
    expect((await connect(null)).refused).toBe(401);
    expect((await connect("unknown")).refused).toBe(401);
    expect((await connect("stranger")).refused).toBe(404);
    expect((await connect("owner", G2)).refused).toBe(404);
    expect((await connect("owner", "not-a-uuid")).refused).toBe(404);
    // Expected answers, not failures of the server.
    expect(failures).toEqual([]);
  });

  it("delivers events and answers pings", async () => {
    await start();
    const c = await connect("editor");
    c.ws.send(JSON.stringify({ type: "ping" }));
    await vi.waitFor(() => expect(c.messages.map((m) => m.type)).toEqual(["hello", "pong"]));
    publish(G1, comment);
    await vi.waitFor(() => expect(c.messages.at(-1)!.type).toBe("comment.posted"));
  });

  it("closes a socket that sends more than a ping needs", async () => {
    await start();
    const c = await connect("owner");
    c.ws.send("x".repeat(5000));
    expect(await c.closed).toBe(1009);
    expect((await connect("owner")).refused).toBeUndefined();
  });
});

describe("losing access while connected", () => {
  it.each<[string, () => void, number]>([
    ["logged out", () => delete db.sessions.editor, 4401],
    ["account disabled", () => (db.sessions.editor!.userStatus = "disabled"), 4401],
    ["studio suspended", () => (db.sessions.editor!.tenantStatus = "suspended"), 4401],
    ["gallery no longer shared", () => db.sharedWith.clear(), 4404],
  ])("%s: closes the connection, others stay", async (_n, lose, code) => {
    await start();
    const editor = await connect("editor");
    db.sessions.other = { userStatus: "active", tenantStatus: "active", role: "owner" };
    const other = _n === "studio suspended" ? null : await connect("other");
    lose();
    expect(await editor.closed).toBe(code);
    publish(G1, comment);
    if (other) {
      await vi.waitFor(() => expect(other.messages.at(-1)!.type).toBe("comment.posted"));
    }
    expect(editor.messages.map((m) => m.type)).not.toContain("comment.posted");
  });
});

describe("re-check", () => {
  it("reads a session once per round, however many sockets it has", async () => {
    await start();
    for (let i = 0; i < 10; i++) await connect("owner");
    db.sessionReads = 0;
    await sleep(CHECK_MS * 5);
    expect(db.sessionReads).toBeGreaterThan(0);
    expect(db.sessionReads).toBeLessThanOrEqual(6);
  });

  it("stops when nobody is connected", async () => {
    await start();
    const c = await connect("owner");
    c.ws.close();
    await c.closed;
    await sleep(CHECK_MS * 2);
    db.sessionReads = 0;
    await sleep(CHECK_MS * 4);
    expect(db.sessionReads).toBe(0);
  });

  it("keeps connections through a short database outage", async () => {
    await start();
    const c = await connect("owner");
    db.down = true;
    await sleep(CHECK_MS * 4);
    db.down = false;
    await sleep(CHECK_MS * 2);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("closes them for a reconnect when access cannot be confirmed for too long", async () => {
    await start(CHECK_MS * 3);
    const c = await connect("owner");
    db.down = true;
    expect(await c.closed).toBe(1013);
  });
});
