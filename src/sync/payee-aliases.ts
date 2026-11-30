/**
 * Persisted payee-alias store.
 *
 * Maps a (normalized) bank description → a preferred YNAB payee NAME so that
 * arbitrary / translated renames a user made in review (e.g. `בי דראגסטורס` → `BE`)
 * auto-apply on the next sync. It is consulted FIRST by `resolvePayeeAndCategory`
 * (explicit user intent beats inferred YNAB history), before the substring fallback.
 *
 * The store value is a payee NAME only — the category is still derived from that
 * payee's YNAB history via `findPayeeCategory`, so a recategorization never goes stale.
 *
 * Pure logic (`buildAliasLookup`/`lookupAlias`/`upsertAlias`) is separated from the
 * file I/O (`loadAliasStore` to look, `updateLiveAliasStore` to change) so the
 * lookup/upsert can be unit-tested with no fs. On-disk keys are the RAW bank
 * descriptions (human-readable and hand-editable in the live file); normalization happens
 * at load time so the file stays diff-able.
 */
import path from 'node:path';
import { normalizePayeeName, isTransferPayeeName } from './matcher.js';
import { lookAtStoreFile, updateStoreFile, type KeptListener, type Usable } from './store-file.js';

/** On-disk shape. `aliases` keys are RAW bank descriptions; value = preferred payee name. */
export interface PayeeAliasStore {
  /** Schema ref for editor validation (mirrors accounts.example.json). Not persisted on write. */
  $schema?: string;
  /** rawBankDescription -> preferred YNAB payee NAME (no category). */
  aliases: Record<string, string>;
}

function getConfigDir(configDir?: string): string {
  return configDir ?? path.join(process.cwd(), 'config');
}

/**
 * True when `{description → payeeName}` is a real, non-trivial alias worth storing/serving:
 * non-blank on both sides, not a self-alias (the description already normalizes to the
 * payee — those carry forward via the existing history/substring path, so we ignore them),
 * and the payee is not YNAB's own transfer-payee label (`isTransferPayeeName`) — such a
 * string is not a payee at all, and applying it as a rename would silently corrupt every
 * future sync (see `isTransferPayeeName`'s doc comment in matcher.ts for the full story).
 * Single source of truth for "is this a meaningful alias", shared by build + upsert — gating
 * it HERE (rather than only at the write site) makes the transfer-label guard retroactive:
 * even a hand-edited or previously-poisoned `config/payee-aliases.json` can never SERVE such
 * an alias, because `buildAliasLookup` runs every entry through this same check on load.
 */
function isMeaningfulAlias(description: string, payeeName: string): boolean {
  const key = normalizePayeeName(description);
  return (
    key !== '' &&
    payeeName.trim() !== '' &&
    key !== normalizePayeeName(payeeName) &&
    !isTransferPayeeName(payeeName)
  );
}

/**
 * Build the runtime lookup: normalize(description) -> payee name. Pure.
 * Skips blank entries and trivial self-aliases (see `isMeaningfulAlias`).
 */
export function buildAliasLookup(store: PayeeAliasStore): Map<string, string> {
  const m = new Map<string, string>();
  for (const [desc, payee] of Object.entries(store?.aliases ?? {})) {
    if (isMeaningfulAlias(desc, payee)) m.set(normalizePayeeName(desc), payee.trim());
  }
  return m;
}

/** Look up a preferred payee for a raw bank description. Pure. Returns null on a miss. */
export function lookupAlias(description: string, lookup: Map<string, string>): string | null {
  return lookup.get(normalizePayeeName(description)) ?? null;
}

/**
 * Idempotent pure upsert of `{description -> payeeName}`. Returns a NEW store on change,
 * the SAME ref on a no-op (so callers can count real changes). No-ops on: blank payee or
 * description, a trivial rename (`normalize(desc) === normalize(payee)`), or an entry that
 * already maps the same normalized key to the same value under the same raw key. Keeps one
 * entry per normalized key (a re-rename collapses onto the new raw key + value).
 */
export function upsertAlias(
  store: PayeeAliasStore,
  description: string,
  payeeName: string
): PayeeAliasStore {
  if (!isMeaningfulAlias(description, payeeName)) return store; // blank / trivial self-alias
  const rawKey = description.trim();
  const val = payeeName.trim();
  const normKey = normalizePayeeName(rawKey);

  // One pass: copy unrelated entries, collapse every entry sharing this normalized key onto a
  // single (rawKey → val), and track whether anything actually changed — a true no-op returns
  // the SAME ref so the capture path can count real changes.
  const next: Record<string, string> = {};
  let placed = false;
  let changed = false;
  for (const [k, v] of Object.entries(store.aliases ?? {})) {
    if (normalizePayeeName(k) === normKey) {
      if (!placed) {
        next[rawKey] = val;
        placed = true;
        if (k !== rawKey || v !== val) changed = true; // raw key renamed or value updated
      } else {
        changed = true; // dropping a duplicate entry that shared this normalized key
      }
    } else {
      next[k] = v;
    }
  }
  if (!placed) {
    next[rawKey] = val; // brand-new normalized key
    changed = true;
  }
  return changed ? { ...store, aliases: next } : store;
}

const LIVE_FILE = 'payee-aliases.json';

/** The top-level keys an alias document carries. Anything else would not survive a rewrite. */
const KNOWN_KEYS = new Set(['$schema', 'aliases']);

/**
 * Whether a parsed document is an alias store, and what of it would be lost.
 *
 * It must have an `aliases` object. An alias whose value is not text is left out: it cannot
 * name a payee, and it used to crash the worker. A key other than `aliases` and `$schema` is
 * not carried along. `dropped` names each such part.
 */
function validateStore(parsed: unknown): Usable<PayeeAliasStore> {
  const raw: unknown = (parsed as { aliases?: unknown } | null)?.aliases;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: 'it has no `aliases` object' };
  }
  const all = Object.entries(raw);
  const aliases = Object.fromEntries(
    all.filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  );

  const lost: string[] = [];
  const lostAliases = all.length - Object.keys(aliases).length;
  if (lostAliases > 0) lost.push(`${lostAliases} alias(es) whose value is not text`);
  const unknown = Object.keys(parsed as object).filter((key) => !KNOWN_KEYS.has(key));
  // Quoted: the names come from the file and go to a terminal.
  if (unknown.length > 0) {
    lost.push(`unknown key(s) ${unknown.map((key) => JSON.stringify(key)).join(', ')}`);
  }

  return { ok: true, value: { aliases }, ...(lost.length > 0 ? { dropped: lost.join(', ') } : {}) };
}

/** Look at one alias file. `null` when it is missing or cannot be used (and then it is said). */
function lookAt(file: string): Promise<PayeeAliasStore | null> {
  return lookAtStoreFile(file, validateStore, 'Its aliases are not applied in this run.');
}

/**
 * Load the store to LOOK at it: the gitignored live file (`payee-aliases.json`) only. The
 * committed `payee-aliases.example.json` is a copy-me template and is never read
 * (DECISIONS #92). Never throws and never changes a file: a live file that is missing or
 * cannot be used gives `{aliases:{}}`.
 */
export async function loadAliasStore(configDir?: string): Promise<PayeeAliasStore> {
  const live = await lookAt(path.join(getConfigDir(configDir), LIVE_FILE));
  return { aliases: { ...live?.aliases } };
}

/**
 * Change the LIVE file (`payee-aliases.json`): load it, apply `update`, and write the result.
 * Returns the store as written. The seed is not consulted, so the live file stays minimal:
 * the owner's learned entries and no copies of the seed. `$schema` is not persisted.
 *
 * `update` must be pure and return the store it was given when it has nothing to change; then
 * nothing is written. A live file that cannot be used is moved aside before the new one is
 * written, and one that cannot be read makes this THROW with the file untouched
 * (`updateStoreFile` in `./store-file.ts`). There is no exported "write": aliases that came
 * from the look-only loader cannot be written back.
 *
 * Callers serialize their own calls: only the web server writes, under one lock
 * (`web/src/lib/payee-aliases-store.ts`). `onKept` hears of a copy kept aside first
 * (`updateStoreFile`).
 */
export async function updateLiveAliasStore(
  update: (store: PayeeAliasStore) => PayeeAliasStore,
  configDir?: string,
  now: number = Date.now(),
  onKept?: KeptListener
): Promise<PayeeAliasStore> {
  return updateStoreFile(
    path.join(getConfigDir(configDir), LIVE_FILE),
    validateStore,
    (): PayeeAliasStore => ({ aliases: {} }),
    (store) => {
      const next = update(store);
      return next === store ? store : { aliases: next.aliases };
    },
    now,
    onKept
  );
}
