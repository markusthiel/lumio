/**
 * Lumio API — Super-Admin Auth Plugin
 *
 * Hängt request.superAdmin an (null wenn nicht eingeloggt) und stellt
 * einen Guard request.requireSuperAdmin() bereit. Liest den eigenen
 * Cookie SUPER_ADMIN_COOKIE.
 *
 * Hooks: läuft als preHandler AFTER der normalen Auth — wir lesen das
 * Cookie unabhängig vom normalen Session-Cookie und stören das Tenant-
 * Resolving nicht.
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import fp from "fastify-plugin";

import { config } from "../config.js";
import {
  lookupSuperAdminSession,
  SUPER_ADMIN_COOKIE,
  type SuperAdminContext,
} from "../services/super-auth.js";

declare module "fastify" {
  interface FastifyRequest {
    superAdmin: SuperAdminContext | null;
    requireSuperAdmin(): SuperAdminContext;
  }
}

/** Was ein Super-Admin bei Pflicht-2FA vor der Einrichtung noch darf. */
const TOTP_SETUP_ALLOWED =
  /^\/super\/auth\/(me|logout|login(\/totp)?|totp\/(setup|activate))$/;

async function plugin(app: FastifyInstance) {
  app.decorateRequest("superAdmin", null);

  app.decorateRequest("requireSuperAdmin", function (this: FastifyRequest) {
    if (!this.superAdmin) {
      throw app.httpErrors.unauthorized("super-admin authentication required");
    }
    return this.superAdmin;
  });

  app.addHook(
    "preHandler",
    async (req: FastifyRequest, _reply: FastifyReply) => {
      const token = req.cookies?.[SUPER_ADMIN_COOKIE];
      if (token) {
        req.superAdmin = await lookupSuperAdminSession(token);
      }

      // Pflicht-2FA (#85): Ein Super-Admin ohne aktiven zweiten Faktor
      // darf nur noch sich selbst abfragen, sich abmelden und 2FA
      // einrichten. Alle anderen /super-Endpoints → 403.
      if (
        config.SUPER_ADMIN_REQUIRE_2FA &&
        req.superAdmin &&
        !req.superAdmin.admin.totpEnabled
      ) {
        // Gematchtes Routen-Muster statt roher URL — so kann keine
        // Schreibweise der URL (Encoding, doppelte Slashes) die Sperre
        // umgehen. Das Muster trägt das /api/v1-Präfix des Scopes mit.
        const route = req.routeOptions?.url ?? req.url.split("?")[0];
        const path = route.replace(/^\/api\/v1(?=\/)/, "");
        if (path.startsWith("/super/") && !TOTP_SETUP_ALLOWED.test(path)) {
          return _reply.status(403).send({ error: "super_totp_setup_required" });
        }
      }
    }
  );
}

export default fp(plugin, { name: "lumio-super-admin", dependencies: [] });
