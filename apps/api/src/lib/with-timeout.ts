/** Rejects when `promise` takes longer than `ms`. The Redis client queues
 *  commands while Redis is away instead of failing them, so a request that
 *  must not wait for Redis needs its own limit. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
