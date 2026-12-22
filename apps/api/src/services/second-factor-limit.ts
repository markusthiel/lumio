/**
 * Lumio API — failure limit for second-factor codes, per account
 *
 * The route limits count per IP address, so someone who knows a password
 * could guess codes from many addresses at once. This limit counts per
 * account: a few attempts are free, after that every further one has to wait
 * longer than the one before, up to a maximum. There is no permanent lock.
 *
 *  - An attempt is counted BEFORE the code is checked and forgotten when the
 *    code was right. Counting afterwards would let a burst of parallel
 *    requests all pass the check first.
 *  - Callers count only after the password challenge (login) or a valid
 *    session (turning 2FA off), so strangers cannot slow anyone down.
 *  - Login and turning 2FA off have separate scopes: guessing with a stolen
 *    session must not keep the owner from logging in.
 *
 * If Redis is unreachable, the same limit runs in the memory of this
 * process. Refusing every login instead would lock out everyone with 2FA,
 * super admins included, and allowing every attempt would remove the limit.
 */
import Redis from "ioredis";

import { config } from "../config.js";
import { logger } from "../logger.js";

export type SecondFactorScope =
  | "user-login"
  | "user-disable"
  | "super-login"
  | "super-disable";

const FREE_ATTEMPTS = 5;
const BASE_DELAY_MS = 30 * 1000;
const MAX_DELAY_MS = 15 * 60 * 1000;
/** The count is forgotten this long after the last attempt. */
const COUNT_TTL_MS = 24 * 60 * 60 * 1000;

let _redis: Redis | null = null;
function redis(): Redis {
  if (_redis) return _redis;
  // Short timeouts: a login must not hang while Redis is down.
  _redis = new Redis(config.REDIS_URL, {
    maxRetriesPerRequest: 1,
    commandTimeout: 1000,
  });
  _redis.on("error", (err) =>
    logger.warn({ err: err.message }, "second-factor limit: redis error")
  );
  return _redis;
}

function keys(scope: SecondFactorScope, accountId: string): [string, string] {
  return [
    `lumio:2fa:count:${scope}:${accountId}`,
    `lumio:2fa:lock:${scope}:${accountId}`,
  ];
}

// Returns the remaining wait in ms, or 0 if the attempt may go ahead (and is
// counted). Same rules as reserveInMemory() below.
const RESERVE_SCRIPT = `
local wait = redis.call('PTTL', KEYS[2])
if wait > 0 then return wait end
local n = redis.call('INCR', KEYS[1])
redis.call('PEXPIRE', KEYS[1], ARGV[4])
local over = n - tonumber(ARGV[1])
if over >= 0 then
  local delay = math.min(tonumber(ARGV[2]) * 2 ^ math.min(over, 20), tonumber(ARGV[3]))
  redis.call('SET', KEYS[2], '1', 'PX', string.format('%d', delay))
end
return 0
`;

interface MemoryEntry {
  count: number;
  lockedUntil: number;
  expiresAt: number;
}
const memory = new Map<string, MemoryEntry>();

function reserveInMemory(key: string): number {
  const now = Date.now();
  for (const [k, e] of memory) if (e.expiresAt <= now) memory.delete(k);
  const entry = memory.get(key) ?? { count: 0, lockedUntil: 0, expiresAt: 0 };
  if (entry.lockedUntil > now) return entry.lockedUntil - now;
  entry.count += 1;
  entry.expiresAt = now + COUNT_TTL_MS;
  const over = entry.count - FREE_ATTEMPTS;
  if (over >= 0) {
    entry.lockedUntil =
      now + Math.min(BASE_DELAY_MS * 2 ** Math.min(over, 20), MAX_DELAY_MS);
  }
  memory.set(key, entry);
  return 0;
}

/** Counts one attempt. Returns 0 if the code may be checked, otherwise the
 *  number of seconds to wait; the code must then not be checked at all. */
export async function reserveSecondFactorAttempt(
  scope: SecondFactorScope,
  accountId: string
): Promise<number> {
  const [countKey, lockKey] = keys(scope, accountId);
  let waitMs: number;
  try {
    waitMs = Number(
      await redis().eval(
        RESERVE_SCRIPT,
        2,
        countKey,
        lockKey,
        FREE_ATTEMPTS,
        BASE_DELAY_MS,
        MAX_DELAY_MS,
        COUNT_TTL_MS
      )
    );
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "second-factor limit: redis unavailable, counting in memory");
    waitMs = reserveInMemory(countKey);
  }
  return Math.ceil(waitMs / 1000);
}

/** Forgets the attempts of an account after a correct code. */
export async function clearSecondFactorAttempts(
  scope: SecondFactorScope,
  accountId: string
): Promise<void> {
  const [countKey, lockKey] = keys(scope, accountId);
  memory.delete(countKey);
  try {
    await redis().del(countKey, lockKey);
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "second-factor limit: could not clear attempts");
  }
}
