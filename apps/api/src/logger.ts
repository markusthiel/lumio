/**
 * Lumio API — Pino Logger
 *
 * Wir geben Fastify die Logger-OPTIONEN, nicht eine fertige Instanz —
 * das vermeidet Type-Konflikte zwischen pino und Fastifys eigenen Logger-Types.
 * Für direkte Logger-Verwendung außerhalb von Fastify (z.B. bootstrap.ts)
 * exportieren wir zusätzlich eine eigene Pino-Instanz.
 */
import pino, { type LoggerOptions } from "pino";
import { config } from "./config.js";

/** Request fields for the log. Same as Fastify's default, but the URL
 *  without its query string: query strings carry secrets (print order
 *  confirmation tokens, setup/reset/e-mail confirmation tokens, unsubscribe
 *  tokens) that do not belong in logs. */
export function requestLogSerializer(req: {
  method: string;
  url: string;
  hostname?: string;
  ip?: string;
  socket?: { remotePort?: number };
}) {
  const url = typeof req.url === "string" ? req.url.split("?")[0] : req.url;
  return {
    method: req.method,
    url,
    hostname: req.hostname,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

export const loggerOptions: LoggerOptions = {
  level: config.LOG_LEVEL,
  serializers: { req: requestLogSerializer },
  ...(config.NODE_ENV === "development"
    ? {
        transport: {
          target: "pino-pretty",
          options: {
            colorize: true,
            translateTime: "HH:MM:ss.l",
            ignore: "pid,hostname",
          },
        },
      }
    : {}),
};

export const logger = pino(loggerOptions);
