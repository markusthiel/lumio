/**
 * Lumio API — Cache-Control default
 *
 * API responses depend on the session, the visitor cookie or the request
 * host. Without a Cache-Control header a shared cache in front of Lumio (CDN,
 * company proxy) may store them and hand them to somebody else. A route whose
 * response may be kept sets its own header; that one stays.
 */
import type { FastifyInstance } from "fastify";

export function registerCacheDefault(app: FastifyInstance) {
  app.addHook("onSend", async (_req, reply) => {
    if (!reply.hasHeader("cache-control")) {
      reply.header("Cache-Control", "private, no-store");
    }
  });
}
