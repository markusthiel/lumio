/**
 * Lumio API — WebSocket Routes
 *
 * Push-Channel statt Polling. Studio-Clients verbinden sich mit
 * `/ws/galleries/:id`, bekommen anschließend File-Status-Updates und andere
 * Gallery-Events live ohne Polling-Last.
 *
 * Auth: gleich wie für REST — der Cookie wird vom @fastify/cookie-Plugin
 * gelesen, das auth-Plugin setzt req.session. It is checked before the
 * upgrade, so a request without access gets 401 or 404 and never a socket.
 *
 * A connection can outlive the access it was opened with, so all open ones
 * are checked again every CHECK_EVERY_MS and closed with 4401 (session or
 * token gone, account or studio blocked) or 4404 (gallery gone or no longer
 * shared). The client does not reconnect after these two codes.
 *
 * Protokoll: JSON-Messages vom Server an den Client, vom Client kommen
 * nur Pings (alle 30s) als Heartbeat. Wir antworten auf Pings mit Pongs,
 * sonst halten manche Proxies (auch Caddy bei langem Idle) die
 * Verbindung nicht offen.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import websocketPlugin, { type WebSocket } from "@fastify/websocket";

import { prisma } from "../db.js";
import { resolveSession, SESSION_COOKIE, type Credentials } from "../plugins/auth.js";
import type { SessionContext } from "../services/auth.js";
import { subscribe } from "../services/events.js";
import { galleryAccessWhere } from "../lib/gallery-access.js";

/** How long a connection may outlive the access it was opened with. */
const CHECK_EVERY_MS = 30_000;
/** How long connections stay open while the database gives no answer. */
const GRACE_MS = 5 * 60_000;
/** Connections checked at the same time, to spare the database pool. */
const CHECK_BATCH = 10;
/** Clients only send {"type":"ping"}. */
const MAX_MESSAGE_BYTES = 1024;

interface Connection {
  galleryId: string;
  credentials: Credentials;
  /** When access was last confirmed. */
  confirmedAt: number;
  /** Stops the events at once, then closes the socket. */
  end(code: number, reason: string): void;
}

/** Nur Galerien, auf die der User Zugriff hat, dürfen subskribiert werden. */
async function canOpen(session: SessionContext, galleryId: string): Promise<boolean> {
  const gallery = await prisma.gallery.findFirst({
    where: {
      id: galleryId,
      tenantId: session.user.tenantId,
      ...galleryAccessWhere(session),
    },
    select: { id: true },
  });
  return gallery !== null;
}

export async function registerWsRoutes(
  app: FastifyInstance,
  { checkEveryMs = CHECK_EVERY_MS, graceMs = GRACE_MS } = {}
) {
  await app.register(websocketPlugin, {
    options: { maxPayload: MAX_MESSAGE_BYTES },
  });

  const connections = new Set<Connection>();
  let timer: NodeJS.Timeout | null = null;
  let checking = false;

  async function checkAll() {
    // Also while a round hangs on the database: without a confirmation for
    // too long the connection ends. 1013 = try again later, the client
    // reconnects and is checked then.
    for (const c of connections) {
      if (Date.now() - c.confirmedAt > graceMs) c.end(1013, "try_again_later");
    }
    if (checking) return;
    checking = true;
    try {
      // One session lookup per user and round, however many tabs are open.
      const sessions = new Map<string, Promise<SessionContext | null>>();
      const sessionOf = (credentials: Credentials) => {
        const key = JSON.stringify([
          credentials.cookies[SESSION_COOKIE],
          credentials.headers.authorization,
        ]);
        let session = sessions.get(key);
        if (!session) {
          session = resolveSession(credentials);
          sessions.set(key, session);
        }
        return session;
      };
      const all = [...connections];
      for (let i = 0; i < all.length; i += CHECK_BATCH) {
        await Promise.all(
          all.slice(i, i + CHECK_BATCH).map(async (c) => {
            try {
              const session = await sessionOf(c.credentials);
              if (!session) return c.end(4401, "unauthorized");
              if (!(await canOpen(session, c.galleryId))) return c.end(4404, "not_found");
              c.confirmedAt = Date.now();
            } catch (err) {
              // No answer is not a "no": keep it until graceMs is over.
              app.log.warn({ err }, "ws: access check failed");
            }
          })
        );
      }
    } finally {
      checking = false;
    }
  }

  function add(connection: Connection) {
    connections.add(connection);
    if (!timer) {
      timer = setInterval(() => void checkAll(), checkEveryMs);
      timer.unref();
    }
  }

  function remove(connection: Connection) {
    connections.delete(connection);
    if (connections.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  app.get<{ Params: { id: string } }>(
    "/ws/galleries/:id",
    {
      websocket: true,
      preHandler: async (req, reply) => {
        // Replies instead of requireAuth(): browsers retry, and the error
        // handler would log every refused handshake as an error.
        const { session } = req;
        if (!session) return reply.status(401).send({ error: "unauthorized" });
        const isUuid = z.string().uuid().safeParse(req.params.id).success;
        if (!isUuid || !(await canOpen(session, req.params.id))) {
          return reply.status(404).send({ error: "not_found" });
        }
      },
    },
    (socket: WebSocket, req) => {
      const galleryId = req.params.id;

      // Wenn alles passt: subscribe und Forward
      const unsubscribe = subscribe(galleryId, (event) => {
        try {
          socket.send(JSON.stringify(event));
        } catch {
          // Socket ist auf dem Weg ins Off — ignorieren, der close-Handler
          // räumt gleich auf.
        }
      });

      const connection: Connection = {
        galleryId,
        credentials: { cookies: req.cookies, headers: req.headers, ip: req.ip },
        confirmedAt: Date.now(),
        end(code, reason) {
          unsubscribe();
          remove(connection);
          socket.close(code, reason);
        },
      };
      add(connection);

      socket.on("message", (raw: Buffer) => {
        // Wir interpretieren nur Heartbeats. Alles andere ignorieren.
        try {
          const msg = JSON.parse(raw.toString());
          if (msg?.type === "ping") {
            socket.send(JSON.stringify({ type: "pong", t: Date.now() }));
          }
        } catch {
          // ignore garbage
        }
      });

      socket.on("close", () => {
        unsubscribe();
        remove(connection);
      });

      // Erstes Lebenszeichen, damit der Client weiß: ich bin verbunden
      socket.send(JSON.stringify({ type: "hello", galleryId }));
    }
  );
}
