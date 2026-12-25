/**
 * Promise-chain write lock for a single-document store.
 *
 * Each store file (the payee-alias file, the sync-decisions ledger) is one document read
 * and rewritten whole, so overlapping writers — e.g. a cross-account import or a
 * multi-session "Finish review", both of which touch the same file once per session —
 * would clobber each other without serialization.
 *
 * A store takes its lock from `sharedWriteLock(name)`, which keeps ONE lock per name on
 * `globalThis`. A lock created at module level would be one lock per ROUTE under `next dev`,
 * where each route is its own module graph: the import route and the close route would each
 * hold their own and never queue behind each other. That is why the lock factory
 * itself is not exported. The session locks and the job registry live on `globalThis` for the
 * same reason.
 *
 * `session-store.ts` keeps its own KEYED variant (`withSessionLock`): it locks per session
 * id and prunes map entries, which is a different shape from this single-chain lock.
 */
export type WriteLock = <T>(fn: () => Promise<T>) => Promise<T>;

/** An independent lock. Callers queue behind whoever holds it, FIFO. */
function createWriteLock(): WriteLock {
  let tail: Promise<void> = Promise.resolve();

  return async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = tail;
    let release!: () => void;
    tail = new Promise<void>((r) => (release = r));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

/**
 * The lock over `config/accounts.json`: the account route holds it from read to rename, and a
 * job start waits on it before it reads the mappings (DECISIONS #1082).
 */
export const ACCOUNTS_CONFIG_LOCK = 'accounts-config';

const SHARED_LOCKS_KEY = '__ynabSyncWriteLocks';

/**
 * The one lock for `name` in this process, whichever copy of this module asks. Names are few
 * and fixed (one per store file), so entries are never removed.
 */
export function sharedWriteLock(name: string): WriteLock {
  const g = globalThis as typeof globalThis & { [SHARED_LOCKS_KEY]?: Map<string, WriteLock> };
  g[SHARED_LOCKS_KEY] ??= new Map();
  let lock = g[SHARED_LOCKS_KEY].get(name);
  if (lock === undefined) {
    lock = createWriteLock();
    g[SHARED_LOCKS_KEY].set(name, lock);
  }
  return lock;
}
