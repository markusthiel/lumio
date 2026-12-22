/**
 * Lumio API — the global rate limit.
 *
 * Counted per visitor address (see rate-limit-key.ts). One address stands for
 * many visitors: Docker's gateway. Caddy passes it on for a proxy on the same
 * host and for IPv6 visitors, because it cannot tell the two apart (see
 * infra/caddy/entrypoint.sh). It gets a larger global limit, so that such an
 * installation stays usable. Limits set on a route (login, unlock …) stay as
 * strict as for anyone else, because an attacker can share that address too.
 */
import { readFileSync } from "node:fs";
import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance } from "fastify";
import { rateLimitKey } from "./rate-limit-key.js";

const MAX_PER_VISITOR = 300;
const MAX_DOCKER_GATEWAY = 3000;

/**
 * The gateway of this container's network. API and Caddy share one network,
 * so it is the address Caddy sees. Null if there is no such route or file
 * (for example outside a Linux container).
 */
export function readDockerGateway(file = "/proc/net/route"): string | null {
  let table: string;
  try {
    table = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  for (const line of table.split("\n")) {
    const [, destination, gateway, , , , , mask] = line.trim().split(/\s+/);
    if (destination !== "00000000" || mask !== "00000000") continue;
    if (!/^[0-9A-F]{8}$/i.test(gateway) || gateway === "00000000") continue;
    // The kernel prints the bytes in host order, which is little-endian on
    // every platform Lumio supports.
    return [...Buffer.from(gateway, "hex")].reverse().join(".");
  }
  return null;
}

export async function registerRateLimit(
  app: FastifyInstance,
  dockerGateway: string | null = readDockerGateway()
) {
  let warned = false;
  await app.register(rateLimit, {
    max: (_req, key) => (key === dockerGateway ? MAX_DOCKER_GATEWAY : MAX_PER_VISITOR),
    timeWindow: "1 minute",
    skipOnError: true,
    keyGenerator: (req) => rateLimitKey(req.ip),
    // Also runs for limits set on a route.
    onExceeded: (_req, key) => {
      if (warned || key !== dockerGateway) return;
      warned = true;
      app.log.warn(
        { dockerGateway },
        "rate limit reached by the address of the Docker gateway: all visitors that arrive from " +
          "there share one limit. If a proxy that runs directly on this machine, not in a container, " +
          "forwards to Lumio, set LUMIO_TRUST_DOCKER_GATEWAY=true, CADDY_HTTP_PORT=127.0.0.1:<port> and " +
          "CADDY_HTTPS_PORT=127.0.0.1:<port> in .env. For a proxy in a container and for " +
          'IPv6 visitors see docs/SELFHOSTING.md, "Behind a proxy or CDN".'
      );
    },
  });
}
