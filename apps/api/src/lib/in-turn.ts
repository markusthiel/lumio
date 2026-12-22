const turns = new Map<string, Promise<unknown>>();

/**
 * Runs `fn` after all earlier calls with the same key in this process.
 *
 * For work that takes a database lock: the lock alone would do across API
 * nodes, but every request waiting for it holds a connection, and a burst of
 * one studio would take them all.
 */
export async function inTurn<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (turns.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  turns.set(key, run);
  try {
    return await run;
  } finally {
    if (turns.get(key) === run) turns.delete(key);
  }
}
