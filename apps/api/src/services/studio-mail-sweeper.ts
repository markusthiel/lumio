/**
 * Lumio API — sends the studio mails that waited for a cooldown
 * (services/mail-cooldown.ts). Runs in every API node; each mail is handed
 * to one of them.
 */
import { logger } from "../logger.js";
import { sendDueStudioMails } from "./notifier.js";

const TICK_INTERVAL_MS = 60_000;
let _interval: NodeJS.Timeout | null = null;
/** The run in progress. While Redis is away it waits; no second one piles up
 *  behind it. */
let _running: Promise<void> | null = null;

function tick(): void {
  _running ??= sendDueStudioMails()
    .catch((err) => logger.warn({ err }, "studio_mail.sweeper.failed"))
    .finally(() => {
      _running = null;
    });
}

/** For the shutdown: resolves when no run is in progress. */
export async function studioMailSweepDone(): Promise<void> {
  await _running;
}

export function startStudioMailSweeper(): void {
  if (_interval) return;
  _interval = setInterval(tick, TICK_INTERVAL_MS);
}

export function stopStudioMailSweeper(): void {
  if (!_interval) return;
  clearInterval(_interval);
  _interval = null;
}
