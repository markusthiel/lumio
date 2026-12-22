/**
 * Lumio API — cooldown for studio mails about one visitor
 *
 * A visitor may post many comments in a row. The first one is mailed at once;
 * what follows is collected and goes out as one mail when the cooldown ends.
 * Nothing is dropped, there are only fewer mails.
 *
 * The state is in Redis, so it holds across API nodes. Per link ("access")
 * and kind there is a cooldown key and a list of what waits; one sorted set
 * holds what is due when.
 */
import { withTimeout } from "../lib/with-timeout.js";
import { logger } from "../logger.js";
import { queueRedis } from "./queue.js";

/** Long enough to cover somebody commenting picture after picture, short
 *  enough that the studio still hears of it soon. */
export const MAIL_COOLDOWN_MS = 10 * 60 * 1000;

/** How long one API node has for sending a bundle before another one may.
 *  Well above the preview image (30 s) and the mail server together. */
export const MAIL_LEASE_MS = 2 * 60 * 1000;

/** How long an event waits for Redis before its mail goes out without. */
const REDIS_TIMEOUT_MS = 2_000;

/** "order": print orders over a mail limit, per gallery instead of link. */
export type StudioMailKind = "comment" | "selection" | "order";

const PREFIX = "lumio:studio-mail";
const DUE_KEY = `${PREFIX}:due`;

/** Keys of one link; `member` is its entry in the sorted set. */
function keysOf(member: string): [string, string, string] {
  return [`${PREFIX}:cooldown:${member}`, `${PREFIX}:pending:${member}`, DUE_KEY];
}

// 1 = mail now. 0 = added to the list. While a list waits, new events join
// it even if the cooldown is over, so that the mails stay in order.
// ARGV: member, id, now (ms), cooldown (ms).
const EVENT_SCRIPT = `
if redis.call('EXISTS', KEYS[2]) == 0
  and redis.call('SET', KEYS[1], '1', 'PX', ARGV[4], 'NX') then return 1 end
redis.call('RPUSH', KEYS[2], ARGV[2])
local wait = math.max(redis.call('PTTL', KEYS[1]), 0)
redis.call('ZADD', KEYS[3], 'NX', tonumber(ARGV[3]) + wait, ARGV[1])
return 0
`;

// Lends a list to one API node: it is due again when the lease ends, and
// stays complete until FINISH_SCRIPT takes out what was sent.
// ARGV: member, now (ms), end of the lease (ms).
const CLAIM_SCRIPT = `
local due = redis.call('ZSCORE', KEYS[3], ARGV[1])
if not due or tonumber(due) > tonumber(ARGV[2]) then return false end
redis.call('ZADD', KEYS[3], ARGV[3], ARGV[1])
return redis.call('LRANGE', KEYS[2], 0, -1)
`;

// Takes the sent entries out and starts the next cooldown. What came in
// meanwhile waits for its end. Does nothing when another node has the list.
// ARGV: member, end of the lease (ms), sent entries, now (ms), cooldown (ms).
const FINISH_SCRIPT = `
if tonumber(redis.call('ZSCORE', KEYS[3], ARGV[1]) or '0') ~= tonumber(ARGV[2]) then return 0 end
redis.call('LTRIM', KEYS[2], ARGV[3], -1)
redis.call('SET', KEYS[1], '1', 'PX', ARGV[5])
if redis.call('EXISTS', KEYS[2]) == 1 then
  redis.call('ZADD', KEYS[3], tonumber(ARGV[4]) + tonumber(ARGV[5]), ARGV[1])
else
  redis.call('ZREM', KEYS[3], ARGV[1])
end
return 1
`;

/**
 * Asks whether the mail for this event may go out now. False = it waits and
 * comes back from claimDueMails(). Without Redis the answer is true: a mail
 * too many is better than a lost one.
 */
export async function mayMailNow(
  kind: StudioMailKind,
  accessId: string,
  id: string
): Promise<boolean> {
  const member = `${kind}:${accessId}`;
  try {
    const answer = await withTimeout(
      queueRedis().eval(
        EVENT_SCRIPT,
        3,
        ...keysOf(member),
        member,
        id,
        String(Date.now()),
        String(MAIL_COOLDOWN_MS)
      ),
      REDIS_TIMEOUT_MS
    );
    return Number(answer) === 1;
  } catch (err) {
    logger.warn({ err, kind, accessId }, "studio_mail.cooldown.redis_failed");
    return true;
  }
}

export interface DueMail {
  kind: StudioMailKind;
  accessId: string;
  ids: string[];
}

/** Everything whose cooldown is over. A list counts as sent when the caller
 *  asks for the next one, also when sending threw. If the process stops
 *  before that, it is handed out again: a mail twice rather than none. */
export async function* claimDueMails(): AsyncGenerator<DueMail> {
  const redis = queueRedis();
  const members = await redis.zrangebyscore(DUE_KEY, "-inf", Date.now());
  for (const member of members) {
    const now = Date.now();
    const lease = String(now + MAIL_LEASE_MS);
    const ids = (await redis.eval(
      CLAIM_SCRIPT,
      3,
      ...keysOf(member),
      member,
      String(now),
      lease
    )) as string[] | null;
    if (!ids) continue;
    const [kind, accessId] = member.split(":") as [StudioMailKind, string];
    try {
      yield { kind, accessId, ids };
    } finally {
      await redis.eval(
        FINISH_SCRIPT,
        3,
        ...keysOf(member),
        member,
        lease,
        String(ids.length),
        String(Date.now()),
        String(MAIL_COOLDOWN_MS)
      );
    }
  }
}
