/**
 * File I/O for the sync-decisions ledger (`data/sync-decisions.json`).
 *
 * Split out of `sync-decisions.ts` on purpose: that module is imported by `matcher.ts`,
 * which is bundled into client components, so it must stay free of `node:` builtins. Only
 * the server routes and the sync CLI import THIS module.
 *
 * There are two doors, and no third (`./store-file.ts` has the rules behind both):
 * - `loadDecisionStore` / `loadDecisionLookup` LOOK (the sync worker). They never throw and
 *   never touch the file: a missing or broken ledger must not block a sync. Worst case this
 *   run offers decided rows again.
 * - `updateDecisionStore` CHANGES the ledger (the web server's capture path). There is no
 *   exported "write", so a store that came from the look-only loader cannot be written back.
 */
import path from 'node:path';
import { lookAtStoreFile, updateStoreFile, type KeptListener, type Usable } from './store-file.js';
import {
  DECISION_SCHEMA_VERSION,
  buildDecisionLookup,
  emptyDecisionStore,
  keepReconciliations,
  keepIgnores,
  type DecisionLookup,
  type SyncDecisionStore,
} from './sync-decisions.js';

/** File name inside the data dir. Exported so callers can log/point at it. */
export const DECISIONS_FILE = 'sync-decisions.json';

/** The top-level keys a ledger document carries. Anything else would not survive a rewrite. */
const KNOWN_KEYS = new Set(['schemaVersion', 'decisions', 'ignored']);

function decisionsFile(dataDir?: string): string {
  return path.join(dataDir ?? path.join(process.cwd(), 'data'), DECISIONS_FILE);
}

function isStore(x: unknown): x is SyncDecisionStore {
  return !!x && typeof x === 'object' && Array.isArray((x as SyncDecisionStore).decisions);
}

const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** Whether `rebuilt` carries everything `raw` had: every key of `raw`, with the same value. */
function carriesEverything(raw: unknown, rebuilt: object): boolean {
  if (typeof raw !== 'object' || raw === null) return false;
  const source = raw as Record<string, unknown>;
  const result = rebuilt as Record<string, unknown>;
  return Object.keys(source).every((key) => key in result && result[key] === source[key]);
}

/**
 * How many of `entries` are left out by `keep`, and how many come back without a field they
 * had. `keep` is `keepReconciliations` or `keepIgnores`: each rebuilds an entry from the fields
 * it knows, so a field a later build added, or a `bankAmount` that is not an integer, would
 * vanish on the next write without this count.
 */
function tally(
  entries: unknown[],
  keep: (one: never[]) => object[]
): { malformed: number; trimmed: number } {
  let malformed = 0;
  let trimmed = 0;
  for (const entry of entries) {
    const [rebuilt] = keep([entry] as never[]);
    if (rebuilt === undefined) malformed++;
    else if (!carriesEverything(entry, rebuilt)) trimmed++;
  }
  return { malformed, trimmed };
}
const entries = (n: number): string => `${n} ${n === 1 ? 'entry' : 'entries'}`;

/**
 * Whether a parsed document is a ledger this build can use, and what of it would be lost.
 *
 * Written by ANY other schema version is a no. A newer schema is not guessed at. An OLDER one
 * is dropped rather than migrated, because its `providerKey` values are keyed the pre-schema-3
 * way and a stale key actively blocks the row it describes (see `DECISION_SCHEMA_VERSION`):
 * its rows are offered once more as pending updates and re-recorded under the current key. A
 * missing `schemaVersion` counts as 0, so a typo in a hand edit lands here too.
 *
 * A current-schema document is usable even when part of it is not: `keepReconciliations` and
 * `keepIgnores` leave malformed entries out and rebuild the rest from the fields they know,
 * and a key this build does not know (a mistyped `ignored`, say) is not carried along.
 * `dropped` names each such part, an entry's extra field included, so a reader can say so
 * and a writer can keep the file before it rewrites it.
 */
function validateStore(parsed: unknown): Usable<SyncDecisionStore> {
  if (!isStore(parsed)) return { ok: false, reason: 'it has no `decisions` array' };
  const found = parsed.schemaVersion ?? 0;
  if (found !== DECISION_SCHEMA_VERSION) {
    return {
      ok: false,
      reason:
        `it is schema ${JSON.stringify(found)} with ${entries(parsed.decisions.length)}, ` +
        `and this build writes ${DECISION_SCHEMA_VERSION}`,
    };
  }

  const rawIgnored: unknown = (parsed as { ignored?: unknown }).ignored;
  const decisions = keepReconciliations(parsed.decisions);
  const ignored = keepIgnores(rawIgnored);

  const lost: string[] = [];
  const decisionTally = tally(parsed.decisions, keepReconciliations);
  if (decisionTally.malformed > 0) lost.push(count(decisionTally.malformed, 'malformed decision'));
  if (decisionTally.trimmed > 0) {
    lost.push(`${count(decisionTally.trimmed, 'decision')} with a field this build does not keep`);
  }
  if (Array.isArray(rawIgnored)) {
    const ignoreTally = tally(rawIgnored, keepIgnores);
    if (ignoreTally.malformed > 0) lost.push(count(ignoreTally.malformed, 'malformed ignore'));
    if (ignoreTally.trimmed > 0) {
      lost.push(`${count(ignoreTally.trimmed, 'ignore')} with a field this build does not keep`);
    }
  } else if (rawIgnored !== undefined) {
    lost.push('an `ignored` value that is not a list');
  }
  const unknown = Object.keys(parsed).filter((key) => !KNOWN_KEYS.has(key));
  if (unknown.length > 0) {
    // Quoted: the names come from the file and go to a terminal.
    lost.push(
      `${count(unknown.length, 'unknown key')} (${unknown.map((key) => JSON.stringify(key)).join(', ')})`
    );
  }

  return {
    ok: true,
    value: toDocument({ schemaVersion: DECISION_SCHEMA_VERSION, decisions, ignored }),
    ...(lost.length > 0 ? { dropped: lost.join(', ') } : {}),
  };
}

/** The document as it is written: the current schema version, and `ignored` only when there
 *  are some, so a ledger with no ignores reads exactly as it always has. */
function toDocument(store: SyncDecisionStore): SyncDecisionStore {
  return {
    schemaVersion: DECISION_SCHEMA_VERSION,
    decisions: store.decisions ?? [],
    ...(store.ignored && store.ignored.length > 0 ? { ignored: store.ignored } : {}),
  };
}

/**
 * Load the ledger to LOOK at it. Missing, unreadable or unusable → an empty store for this
 * run. Never throws, and never changes the file.
 */
export async function loadDecisionStore(dataDir?: string): Promise<SyncDecisionStore> {
  const store = await lookAtStoreFile(
    decisionsFile(dataDir),
    validateStore,
    'This run continues with an empty ledger, so rows reconciled or ignored before may be offered again.'
  );
  return store ?? emptyDecisionStore();
}

/**
 * Load the ledger and build its runtime indexes in one call — what every sync entry point
 * actually wants (`matchTransactions`/`runAccountSync` take the lookup, not the store).
 */
export async function loadDecisionLookup(dataDir?: string): Promise<DecisionLookup> {
  return buildDecisionLookup(await loadDecisionStore(dataDir));
}

/**
 * Change the ledger: load it, apply `update`, and write the result (pretty-printed — the file
 * is the escape hatch). Returns the ledger as written.
 *
 * `update` must be pure and return the store it was given when it has nothing to change; then
 * nothing is written. A ledger this build cannot use is moved aside before the new one is
 * written, and one that cannot be read makes this THROW with the file untouched
 * (`updateStoreFile`). For a real schema change the move is the intended migration, with the
 * old file kept instead of destroyed.
 *
 * Callers serialize their own calls: only the web server writes, under one lock
 * (`web/src/lib/sync-decisions-store.ts`). `onKept` hears of a copy kept aside first
 * (`updateStoreFile`).
 */
export async function updateDecisionStore(
  update: (store: SyncDecisionStore) => SyncDecisionStore,
  dataDir?: string,
  now: number = Date.now(),
  onKept?: KeptListener
): Promise<SyncDecisionStore> {
  return updateStoreFile(
    decisionsFile(dataDir),
    validateStore,
    emptyDecisionStore,
    (store) => {
      const next = update(store);
      return next === store ? store : toDocument(next);
    },
    now,
    onKept
  );
}
