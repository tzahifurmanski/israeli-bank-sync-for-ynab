/**
 * Web-side wrapper for the payee-alias store (capture path).
 *
 * Mirrors `sync-decisions-store.ts`: resolves the project-root `config/` dir (the dev server
 * runs from `web/`) and serializes writes behind one lock for the whole process. The live
 * alias file is a single document, so one lock suffices. Only the LIVE file is read or
 * changed; the committed example is a template no loader reads (DECISIONS #92).
 *
 * The pure fold (`upsertAlias`) and the file rules (never write over a live file that could
 * not be loaded, one snapshot a day) live in the shared, unit-tested `@sync/payee-aliases` and
 * `@sync/store-file`; this module adds the cwd convention and the lock.
 */
import path from 'path';
import { getProjectRoot } from './project-root';
import { sharedWriteLock } from './write-lock';
import { updateLiveAliasStore, upsertAlias } from '@sync/payee-aliases';
import type { KeptListener } from '@sync/store-file';

function getConfigDir(): string {
  return path.join(getProjectRoot(), 'config');
}

// One live file → one lock for the whole process (see ./write-lock for why not per module), so
// overlapping imports (e.g. multi-account /review) can't clobber each other's writes.
const withAliasLock = sharedWriteLock('payee-aliases');

/**
 * Fold `{description → payeeName}` renames into the live alias file. Each pair is upserted
 * (idempotent; trivial/blank renames are skipped by `upsertAlias`). Writes only when at least
 * one alias actually changed. Returns the number of aliases changed. `onKept` hears of a copy of
 * the file kept aside before the write (DECISIONS #134).
 */
export async function captureAliases(
  pairs: Array<{ description: string; payeeName: string }>,
  now: number = Date.now(),
  onKept?: KeptListener
): Promise<number> {
  if (pairs.length === 0) return 0;
  let changed = 0;
  await withAliasLock(() =>
    updateLiveAliasStore(
      (live) => {
        changed = 0;
        let store = live;
        for (const { description, payeeName } of pairs) {
          const next = upsertAlias(store, description, payeeName);
          if (next !== store) changed++;
          store = next;
        }
        // `upsertAlias` returns the same store when nothing changed, and then nothing is written.
        return store;
      },
      getConfigDir(),
      now,
      onKept
    )
  );
  return changed;
}
