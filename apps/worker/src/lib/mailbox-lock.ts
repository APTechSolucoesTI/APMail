import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Redis } from 'ioredis';

/** Handed to the locked work. Long, resumable work (archive imports) calls
 * yieldIfWanted() between units so short syncs of the same mailbox are not starved. */
export type MailboxLease = {
  /** Gives the lock to a waiting sync and takes it back afterwards. True when it yielded. */
  yieldIfWanted: () => Promise<boolean>;
};
export type MailboxLockOptions = {
  /** The holder hands the lock over between units of work (see MailboxLease). */
  yieldable?: boolean;
  /** Lock TTL; renewed while held. Shorter TTLs let a crashed holder's lock expire sooner. */
  ttlMs?: number;
};
const YIELD_PREFIX = 'yield:';
/** How long a short sync waits for a yieldable holder to hand over the lock. */
const WAIT_FOR_YIELD_MS = 120000;
/** A yielded holder waits at most this long to get its lock back. */
const REACQUIRE_MS = 30 * 60000;
const lockKey = (mailboxId: string) => 'lock:mailbox-sync:' + mailboxId;
const wantKey = (mailboxId: string) => 'lock:mailbox-sync-wanted:' + mailboxId;
const RELEASE =
  "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end";
const RENEW =
  "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('pexpire',KEYS[1],ARGV[2]) else return 0 end";

export async function withMailboxLock<T>(
  redis: Redis,
  mailboxId: string,
  jobId: string,
  work: (lease: MailboxLease) => Promise<T>,
  waitMs = 0,
  options: MailboxLockOptions = {},
): Promise<T | 'skipped'> {
  const key = lockKey(mailboxId),
    ttl = options.ttlMs ?? 600000,
    token = (options.yieldable ? YIELD_PREFIX : '') + jobId + ':' + randomUUID(),
    start = Date.now();
  while ((await redis.set(key, token, 'PX', ttl, 'NX')) !== 'OK') {
    let limit = waitMs;
    if (!options.yieldable) {
      // A yieldable holder (archive import) releases the lock between messages when asked.
      const holder = await redis.get(key);
      if (holder?.startsWith(YIELD_PREFIX)) {
        limit = Math.max(waitMs, WAIT_FOR_YIELD_MS);
        await redis.set(wantKey(mailboxId), '1', 'PX', 30000);
      }
    }
    if (Date.now() - start >= limit) return 'skipped';
    await delay(200);
  }
  if (!options.yieldable) await redis.del(wantKey(mailboxId)).catch(() => undefined);
  let lost = false,
    held = true;
  const renew = setInterval(
    () => {
      if (!held) return;
      void redis
        .eval(RENEW, 1, key, token, ttl)
        .then((ok) => {
          if (!ok && held) lost = true;
        })
        .catch(() => {
          if (held) lost = true;
        });
    },
    Math.min(60000, Math.floor(ttl / 3)),
  );
  const lease: MailboxLease = {
    yieldIfWanted: async () => {
      if (!options.yieldable || !held) return false;
      if (!(await redis.exists(wantKey(mailboxId)))) return false;
      held = false;
      await redis.eval(RELEASE, 1, key, token);
      // Give the waiting sync time to take the lock (it polls every 200 ms).
      await delay(500);
      const since = Date.now();
      while ((await redis.set(key, token, 'PX', ttl, 'NX')) !== 'OK') {
        if (Date.now() - since >= REACQUIRE_MS)
          throw new Error('A caixa ficou ocupada por tempo demais. A importação será retomada.');
        await delay(250);
      }
      held = true;
      return true;
    },
  };
  try {
    const result = await work(lease);
    if (lost) throw new Error('Lock da caixa expirou.');
    return result;
  } finally {
    clearInterval(renew);
    if (held) await redis.eval(RELEASE, 1, key, token).catch(() => undefined);
  }
}
