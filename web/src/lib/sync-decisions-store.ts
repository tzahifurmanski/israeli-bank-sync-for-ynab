/**
 * Web-side wrapper for the sync-decisions ledger (the capture path).
 *
 * Mirrors `payee-aliases-store.ts`: resolves the project-root `data/` dir (the dev server
 * runs from `web/`) and serializes writes behind one lock for the whole process, so a
 * cross-account import or close — which touches several sessions in one flow — can't clobber
 * itself.
 *
 * The pure fold (`upsertDecision`/`pruneDecisions`) lives in the shared, unit-tested
 * `@sync/sync-decisions`; the file rules (never write over a ledger that could not be loaded,
 * one snapshot a day) in `@sync/sync-decisions-io` and `@sync/store-file`. This module adds
 * the cwd convention and the lock.
 */
import path from 'path';
import { getProjectRoot } from './project-root';
import { sharedWriteLock } from './write-lock';
import {
  upsertDecision,
  upsertIgnore,
  removeIgnore,
  pruneDecisions,
  DEFAULT_DECISION_MAX_AGE_MS,
  type IgnoreDraft,
  type SyncDecision,
  type SyncDecisionStore,
} from '@sync/sync-decisions';
import { updateDecisionStore } from '@sync/sync-decisions-io';
import type { KeptListener } from '@sync/store-file';

function getDataDir(): string {
  return path.join(getProjectRoot(), 'data');
}

// One ledger file → one lock for the whole process (see ./write-lock for why not per module).
const withDecisionsLock = sharedWriteLock('sync-decisions');

/** Change the ledger under the lock: load, `update`, write. */
function updateLedger(
  update: (store: SyncDecisionStore) => SyncDecisionStore,
  now: number,
  onKept?: KeptListener
): Promise<SyncDecisionStore> {
  return withDecisionsLock(() => updateDecisionStore(update, getDataDir(), now, onKept));
}

/** What a caller records; the timestamp is stamped here so callers stay clock-free. */
export type DecisionInput = Omit<SyncDecision, 'at'>;

/**
 * Fold decisions into `data/sync-decisions.json`. Idempotent per slot (re-deciding a row
 * replaces its entry) and prunes entries past the retention window. Returns the number of
 * decisions recorded.
 *
 * Callers treat this as best-effort: a failure here must never fail an import or a close
 * (worst case a decided row is offered again next sync), so it is always called inside a
 * try/catch at the route level (`captureWithNotices`, which also tells the browser). It DOES
 * fail when the ledger is there and cannot be read: writing then would replace a file that may
 * be perfectly good. `onKept` hears of a copy kept aside before the write.
 */
export async function captureDecisions(
  decisions: DecisionInput[],
  now: number = Date.now(),
  onKept?: KeptListener
): Promise<number> {
  if (decisions.length === 0) return 0;
  const at = new Date(now).toISOString(); // one timestamp for the whole batch
  await updateLedger(
    (store) => {
      let next = store;
      for (const d of decisions) next = upsertDecision(next, { ...d, at });
      return pruneDecisions(next, DEFAULT_DECISION_MAX_AGE_MS, now);
    },
    now,
    onKept
  );
  return decisions.length;
}

/**
 * Fold ignores — rows the user Skipped in a review that was then finished — into the same ledger
 * file, under the same lock. Idempotent per slot, prunes like `captureDecisions`. Best-effort at
 * the route level, exactly like `captureDecisions`: a failure costs a row that comes back once.
 */
export async function captureIgnores(
  ignores: IgnoreDraft[],
  now: number = Date.now(),
  onKept?: KeptListener
): Promise<number> {
  if (ignores.length === 0) return 0;
  const at = new Date(now).toISOString();
  await updateLedger(
    (store) => {
      let next = store;
      for (const e of ignores) next = upsertIgnore(next, { ...e, at });
      return pruneDecisions(next, DEFAULT_DECISION_MAX_AGE_MS, now);
    },
    now,
    onKept
  );
  return ignores.length;
}

/**
 * Un-ignore: drop the ledger entry for this row, so the next sync offers it again. Returns
 * whether there was one. Unlike the captures this THROWS on an I/O failure — the restore route
 * must not report success for an un-ignore that did not stick.
 */
export async function releaseIgnore(
  entry: IgnoreDraft,
  now: number = Date.now()
): Promise<boolean> {
  let released = false;
  await updateLedger((store) => {
    const next = removeIgnore(store, entry);
    released = (next.ignored ?? []).length !== (store.ignored ?? []).length;
    // The same store back means "nothing to write": the file is not touched.
    return released ? next : store;
  }, now);
  return released;
}
