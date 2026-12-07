/**
 * Graceful shutdown on SIGTERM/SIGINT.
 *
 * Docker sends SIGTERM on every deploy and restart. Exiting right away drops
 * whatever is in flight (an /uploads/complete half done, a presigned ZIP
 * link not yet sent) and cuts open WebSockets without a close frame.
 *
 * Order matters:
 *   1. stop timers that would start new work (the sweepers),
 *   2. close the HTTP server: Fastify stops accepting connections, answers
 *      503 on kept-alive ones, waits for in-flight requests and runs the
 *      close hooks (@fastify/websocket closes its sockets there),
 *   3. only then release Redis and Postgres, which those requests still use.
 *
 * A request or socket that never finishes must not keep the process alive,
 * so a timer exits anyway after `timeoutMs`. Keep it below the container's
 * stop grace period (stop_grace_period in docker-compose.yml), after which
 * Docker sends SIGKILL.
 */

export interface ShutdownOptions {
  signal: string;
  /** The running server, or null if the signal arrived during start-up. */
  server: { close(): Promise<unknown> } | null;
  /** Synchronous: stop timers before the server closes. */
  stopTimers: () => void;
  /** Run in order after the server is closed; failures are logged. */
  closeConnections: Array<() => Promise<unknown>>;
  timeoutMs: number;
  log: {
    info(obj: object, msg: string): void;
    warn(obj: object, msg: string): void;
  };
  exit: (code: number) => void;
}

export async function gracefulShutdown(opts: ShutdownOptions): Promise<void> {
  const { log } = opts;
  log.info({ signal: opts.signal }, "shutting down");

  const fallback = setTimeout(() => {
    log.warn({ timeoutMs: opts.timeoutMs }, "shutdown timed out, exiting");
    opts.exit(1);
  }, opts.timeoutMs);
  // Must not be the thing that keeps the event loop alive.
  fallback.unref?.();

  opts.stopTimers();
  if (opts.server) {
    try {
      await opts.server.close();
    } catch (err) {
      log.warn({ err }, "closing the server failed");
    }
  }
  for (const close of opts.closeConnections) {
    try {
      await close();
    } catch (err) {
      log.warn({ err }, "closing a connection failed");
    }
  }

  clearTimeout(fallback);
  opts.exit(0);
}
