/**
 * Persisted sync-decisions ledger.
 *
 * Records TWO kinds of fact. The first — and the reason the ledger exists — is that a bank
 * transaction was **reconciled** with a YNAB transaction, by importing an update onto it. This is needed because a YNAB *pending* row
 * (uncleared, no `import_id`) is STILL uncleared with no `import_id` after we update it —
 * the API forbids setting `import_id` on an existing transaction — so nothing on the YNAB
 * side records that we already handled it, and `isPendingTransaction()` would keep
 * re-offering the same row as a pending update on every sync, forever.
 *
 * The second is an **ignore**: the user Skipped the row in a review that was then finished
 * (Import or Finish review), meaning "I don't want this row, ever" (2026-09-30, reversing the
 * 2026-07-30 "skip = not now" rule at the maintainer's request). "Not now" is leaving a row untriaged —
 * that still comes back next sync. Ignores live in their own `ignored` list, keyed by account +
 * {@link providerKey} + bank amount (+ the YNAB row, for a pending-side skip), so a row the bank
 * later RESTATES comes back for another look. A synced session holds matching rows in
 * `ignoredRows`, visible and restorable — never silently dropped. A row YNAB refused as a
 * duplicate import id (deleted in YNAB, which keeps the id) is recorded the same way, with a
 * `reason` review shows.
 *
 * Schema 1 also persisted dismissals, inside `decisions` (skipped pending rows as
 * `outcome: 'rejected'` pairs, skipped new rows with no `ynabTransactionId`). Those are still
 * dropped on read (see {@link keepReconciliations}); they predate the schema-3 key anyway.
 *
 * Marking the YNAB row `cleared` instead of keeping this ledger was rejected deliberately:
 * YNAB ignores amount changes on split transactions, so a split whose bank amount differs
 * (the case that surfaced this bug) would fall out of the pending tier without ever reaching
 * the exact-amount cleared tier — and would be re-imported as a duplicate.
 *
 * This module is deliberately PURE and dependency-free (no `node:` builtins): `matcher.ts`
 * imports it, and `matcher.ts` is bundled into client components (`/review`, `/session/[id]`,
 * the Zustand store). The graceful file I/O lives next door in `sync-decisions-io.ts`, which
 * only the server routes and the sync CLI import. The transaction key itself
 * (`providerKey`) lives in `matcher.ts` — it is provider-transaction semantics, and keeping
 * it there avoids an import cycle.
 *
 * The on-disk file is plain, pretty-printed JSON on purpose: it is the escape hatch for
 * un-reconciling something (delete the entry, and the row is offered again).
 */
import { IGNORE_REASONS } from './types.js';
import type { IgnoreReason, ProviderTransaction, SyncSession } from './types.js';
import type { DateWindow } from './sync-windows.js';

/**
 * Current on-disk schema.
 *
 * 3 — `providerKey` is `{identifier}|{date}` (see {@link providerKey}). A bare provider
 *     identifier is not unique: Bank Hapoalim reuses one reference number for every instance of
 *     a recurring payment, so a schema-2 key could describe any month's row.
 * 2 — reconciliations only; `ynabTransactionId` always present, `outcome` gone. Keyed by the
 *     bare identifier.
 * 1 — also stored dismissals (see the file header). Keyed the same way as 2.
 *
 * ⚠️ Entries written under an older schema are DROPPED on read, not migrated — their key cannot
 * be rebuilt (the date they need is not stored) and a stale key is strictly worse than none.
 * {@link isSettledWithOther} treats a present-but-different key as "another bank row already owns
 * this YNAB row" and makes every pending tier refuse the match, so the row would fall through to
 * `new` and be CREATED a second time. Dropping it instead re-offers it as a pending update once,
 * which is what an un-migrated reconciliation should look like.
 */
export const DECISION_SCHEMA_VERSION = 3;

/** Default retention for a decision. Long enough to outlive any realistic fetch window. */
export const DEFAULT_DECISION_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;

/** One reconciliation: this bank transaction was imported onto that YNAB transaction. */
export interface SyncDecision {
  /** The YNAB account it happened on — context for a human reading the file. */
  ynabAccountId: string;
  /** Stable key for the bank transaction — see {@link providerKey}. */
  providerKey: string;
  /** The YNAB row the transaction was reconciled with. */
  ynabTransactionId: string;
  /**
   * The bank amount in milliunits (written from 2026-09-27; absent on older entries). The key
   * alone is NOT unique — Hapoalim puts one reference on several same-day rows (two payments
   * to one payee differing only in amount) — so without it the ledger cannot say WHICH of them owns
   * the YNAB row, and whichever the fetch listed first claimed it (the other was silently
   * swallowed). Optional, so no schema bump: an entry without it settles on the key alone and
   * `matchTransactions` breaks the tie itself (see `isKeyOnlySettlement`).
   */
  bankAmount?: number;
  /** ISO 8601 timestamp, for pruning. */
  at: string;
}

/**
 * A decision as it may appear ON DISK — the type of anything freshly parsed from the file,
 * before {@link keepReconciliations} has vetted it. Schema-1 files carry an `outcome` that
 * schema 2 does not write; declaring it HERE (rather than on {@link SyncDecision}) is what
 * keeps the legacy field visible at the one boundary that must handle it, and unrepresentable
 * everywhere downstream. Exported so tests can express a legacy row without casting.
 */
export type StoredDecision = SyncDecision & { outcome?: 'imported' | 'rejected' };

/**
 * One ignore: the user Skipped this bank row and finished the review — never offer it again.
 * See the file header.
 */
export interface IgnoreEntry {
  /** The YNAB account the row belongs to — part of the identity (keys are per provider). */
  ynabAccountId: string;
  /** Stable key for the bank transaction — see {@link providerKey}. */
  providerKey: string;
  /** Bank amount in milliunits. Part of the identity: a restated row deserves another look, and
   *  it tells same-key siblings apart (see `SyncDecision.bankAmount`). */
  bankAmount: number;
  /** Pending side only: the YNAB row the bank row was paired with. An ignore of a pending UPDATE
   *  never suppresses the same bank row offered as NEW (its YNAB row is then gone). */
  ynabTransactionId?: string;
  /** The bank description — context for a human reading the file. */
  description?: string;
  /** Why the row was ignored when it was not the user's Skip (see `IgnoreReason`). Not part of
   *  the identity: Un-ignore removes the entry whatever its reason. Optional, so no schema bump. */
  reason?: IgnoreReason;
  /** ISO 8601 timestamp, for pruning. */
  at: string;
}

/** On-disk shape of `data/sync-decisions.json`. */
export interface SyncDecisionStore {
  schemaVersion: number;
  decisions: SyncDecision[];
  /** Absent on a file written before ignores existed (and whenever there are none). */
  ignored?: IgnoreEntry[];
}

/** A usable recorded `bankAmount` — an integer milliunit value (anything else is ignored). */
function isMilliunits(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

/** Which bank transaction reconciled a YNAB row. */
interface Settlement {
  key: string;
  /** Absent on an entry written before `bankAmount` existed — see `isKeyOnlySettlement`. */
  bankAmount: number | undefined;
}

/** Runtime indexes over the store. Build once per run, query per transaction. */
export interface DecisionLookup {
  /** ynabTransactionId -> the bank transaction that reconciled it. */
  settled: Map<string, Settlement>;
  /** Ignore slots (see `ignoreSlot`). Optional so a hand-built lookup stays valid. */
  ignored?: Set<string>;
  /** Ignore slot -> its `reason`, for the ignores recorded with one. Optional like `ignored`. */
  ignoredReasons?: Map<string, IgnoreReason>;
}

/** The "no ledger" default — every query answers false. */
export const EMPTY_DECISION_LOOKUP: DecisionLookup = {
  settled: new Map(),
  ignored: new Set(),
};

/**
 * True when the provider gave this transaction its own identifier, so the key derived from
 * it is UNIQUE — rather than the date+amount+payee composite fallback, which two genuinely
 * distinct charges (two identical coffees on one day) would share.
 *
 * Also rejects the stringified-nullish sentinels an upstream `String(maybeUndefined)`
 * coercion can produce: `"undefined"` is a truthy string that would otherwise become one
 * shared key for every identifier-less row of that provider. Note this screens the KEY only
 * — `generateImportId` keeps its own weaker `if (!identifier)` guard, so a sentinel reaching
 * it would still yield a shared `import_id`. No caller produces one today (the script that
 * did has since been retired); tightening that guard is a separate change.
 *
 * Its only caller is `providerKey` in `matcher.ts`, which would be a defensible home for it
 * too; it stays here because `matcher.ts` already imports this module and the ledger is what
 * makes key uniqueness matter. Pure.
 */
export function isUniquelyKeyed(tx: ProviderTransaction): tx is ProviderTransaction & {
  identifier: string;
} {
  const id = tx.identifier?.trim();
  return !!id && id !== 'undefined' && id !== 'null';
}

/**
 * True for an entry this version honors. Rejects both malformed rows and the schema-1
 * DISMISSALS described in the file header: a rejected pair (`outcome: 'rejected'`) and an
 * account-scoped ignore (no `ynabTransactionId`). Skipping no longer suppresses anything.
 */
function isReconciliation(d: StoredDecision | undefined): d is StoredDecision {
  return (
    !!d && !!d.ynabAccountId && !!d.providerKey && !!d.ynabTransactionId && d.outcome !== 'rejected'
  );
}

/**
 * Keep only the entries this version honors, dropping any schema-1 dismissal. Applied when
 * the store is read, so the dismissals also disappear from the file on the next write
 * instead of lingering invisibly. Pure.
 */
export function keepReconciliations(decisions: StoredDecision[]): SyncDecision[] {
  const kept: SyncDecision[] = [];
  for (const d of decisions ?? []) {
    if (!isReconciliation(d)) continue;
    // Rebuilt field-by-field rather than spread, so a schema-1 `outcome` (or anything else a
    // future version adds) is never carried back out to the file we rewrite.
    const { ynabAccountId, providerKey, ynabTransactionId, bankAmount, at } = d;
    kept.push({
      ynabAccountId,
      providerKey,
      ynabTransactionId,
      ...(isMilliunits(bankAmount) ? { bankAmount } : {}),
      at,
    });
  }
  return kept;
}

/** A well-formed ignore entry (anything else is dropped on read). */
function isIgnoreEntry(e: unknown): e is IgnoreEntry {
  if (!e || typeof e !== 'object') return false;
  const i = e as IgnoreEntry;
  return (
    typeof i.ynabAccountId === 'string' &&
    !!i.ynabAccountId &&
    typeof i.providerKey === 'string' &&
    !!i.providerKey &&
    isMilliunits(i.bankAmount) &&
    (i.ynabTransactionId === undefined ||
      (typeof i.ynabTransactionId === 'string' && !!i.ynabTransactionId))
  );
}

/**
 * Keep only well-formed ignore entries, rebuilt field-by-field (same reasoning as
 * {@link keepReconciliations}). Pure.
 */
export function keepIgnores(entries: unknown): IgnoreEntry[] {
  if (!Array.isArray(entries)) return [];
  return entries.filter(isIgnoreEntry).map((e) => ({
    ynabAccountId: e.ynabAccountId,
    providerKey: e.providerKey,
    bankAmount: e.bankAmount,
    ...(e.ynabTransactionId !== undefined ? { ynabTransactionId: e.ynabTransactionId } : {}),
    ...(typeof e.description === 'string' ? { description: e.description } : {}),
    // A reason this build does not know is left out (the ignore itself still holds), and the
    // reader reports it like any other field it does not keep.
    ...(isIgnoreReason(e.reason) ? { reason: e.reason } : {}),
    at: e.at,
  }));
}

function isIgnoreReason(value: unknown): value is IgnoreReason {
  return (IGNORE_REASONS as readonly unknown[]).includes(value);
}

/** Identity of an ignore — account + bank row + amount (+ the YNAB row on the pending side). */
function ignoreSlot(
  ynabAccountId: string,
  key: string,
  bankAmount: number,
  ynabTransactionId: string | undefined
): string {
  return JSON.stringify([ynabAccountId, key, bankAmount, ynabTransactionId ?? null]);
}

const slotOfIgnore = (e: Omit<IgnoreEntry, 'at'>): string =>
  ignoreSlot(e.ynabAccountId, e.providerKey, e.bankAmount, e.ynabTransactionId);

/**
 * Did the user ignore this bank row? Pass `ynabTransactionId` for a PENDING match (the ignore is
 * scoped to that pair); omit it for a new row. Pure.
 */
export function isIgnored(
  lookup: DecisionLookup,
  ynabAccountId: string,
  key: string,
  bankAmount: number,
  ynabTransactionId?: string
): boolean {
  return (
    lookup.ignored?.has(ignoreSlot(ynabAccountId, key, bankAmount, ynabTransactionId)) ?? false
  );
}

/**
 * The reason an ignore of this bank row was recorded with, or `undefined` for a user Skip or a row
 * that is not ignored. Same arguments as {@link isIgnored}. Pure.
 */
export function ignoreReason(
  lookup: DecisionLookup,
  ynabAccountId: string,
  key: string,
  bankAmount: number,
  ynabTransactionId?: string
): IgnoreReason | undefined {
  return lookup.ignoredReasons?.get(ignoreSlot(ynabAccountId, key, bankAmount, ynabTransactionId));
}

/**
 * Build the runtime indexes from a store. Pure; tolerates a malformed or schema-1 store.
 *
 * Filters with `isReconciliation` directly rather than via `keepReconciliations`: the store
 * arriving from `loadDecisionStore` is already clean, so rebuilding every entry into objects
 * only the Map's two strings survive would be pure waste on the one path that runs per sync.
 * The guard stays because this is also called with raw stores (tests, and any future caller
 * that has a store in hand) — it must never depend on having been pre-filtered.
 */
export function buildDecisionLookup(store: SyncDecisionStore): DecisionLookup {
  const settled = new Map<string, Settlement>();

  for (const d of store?.decisions ?? []) {
    if (!isReconciliation(d)) continue;
    settled.set(d.ynabTransactionId, {
      key: d.providerKey,
      bankAmount: isMilliunits(d.bankAmount) ? d.bankAmount : undefined,
    });
  }

  const ignores = keepIgnores(store?.ignored);
  const ignored = new Set<string>(ignores.map(slotOfIgnore));
  const ignoredReasons = new Map<string, IgnoreReason>();
  for (const e of ignores) if (e.reason) ignoredReasons.set(slotOfIgnore(e), e.reason);
  return { settled, ignored, ignoredReasons };
}

/**
 * Does this settlement name the bank transaction `key` / `bankAmount`? The amount only breaks a
 * tie between same-key siblings: the caller passes `undefined` when no sibling shares the key
 * (so a provider restating the amount after reconciliation still settles), and an entry without
 * a recorded amount compares the key alone.
 */
function names(s: Settlement, key: string, bankAmount: number | undefined): boolean {
  return (
    s.key === key &&
    (s.bankAmount === undefined || bankAmount === undefined || s.bankAmount === bankAmount)
  );
}

/** True when this exact (YNAB row, bank transaction) pair was already reconciled. Pure. */
export function isSettled(
  lookup: DecisionLookup,
  ynabTransactionId: string,
  key: string,
  bankAmount: number | undefined
): boolean {
  const s = lookup.settled.get(ynabTransactionId);
  return s !== undefined && names(s, key, bankAmount);
}

/**
 * True for a key in `providerKey`'s FALLBACK form, `{date}|{amount}|{normalized description}`:
 * the bank gave the row no identifier. A card company gives none to a charge it has not posted
 * yet, so such a key names no lasting identity — the posted row comes back under another key.
 * Read off the key's shape (a date, then a plain number) because an entry stores only the key;
 * `sync-decisions.test.ts` pins it against `providerKey`'s own output. Pure.
 */
export function isFallbackKey(key: string): boolean {
  return FALLBACK_KEY_PREFIX.test(key);
}
const FALLBACK_KEY_PREFIX = /^\d{4}-\d{2}-\d{2}\|-?\d+(?:\.\d+)?\|/;

/**
 * True when the YNAB row was already reconciled with a DIFFERENT bank transaction that still
 * holds it — it is spoken for, so no tier may give it to another transaction. With a recorded
 * bank amount, a same-key sibling of another amount IS different.
 *
 * `fetchedKeys` holds the `providerKey` of every row in this fetch. An owner with a fallback key
 * (`isFallbackKey`: no bank identifier, typically a charge still pending at the card company)
 * that is missing from it no longer holds the row: the card company posts the charge as a new
 * row, with an identifier and often another date and description, so the old owner never comes
 * back. Holding the row for it made every tier refuse the posted row, which came back as `new` on
 * every sync (a Visa Cal case; DECISIONS #104). The tiers' own amount and date checks
 * then decide who gets it. An owner keyed by its identifier keeps the row even when missing: it
 * may only have aged out of the fetch window. Pure.
 */
export function isSettledWithOther(
  lookup: DecisionLookup,
  ynabTransactionId: string,
  key: string,
  bankAmount: number | undefined,
  fetchedKeys: Pick<ReadonlySet<string>, 'has'>,
  missingWindows?: readonly DateWindow[]
): boolean {
  const s = lookup.settled.get(ynabTransactionId);
  if (s === undefined || names(s, key, bankAmount)) return false;
  if (fetchedKeys.has(s.key) || !isFallbackKey(s.key)) return true;
  if (missingWindows?.length) {
    const date = s.key.slice(0, 10);
    if (missingWindows.some((w) => date >= w.start && date <= w.end)) return true;
  }
  return false;
}

/**
 * True when the YNAB row's reconciliation predates `bankAmount` — it names the key only, so a
 * same-key sibling cannot be told apart from the owner by the ledger alone. Pure.
 */
export function isKeyOnlySettlement(lookup: DecisionLookup, ynabTransactionId: string): boolean {
  const s = lookup.settled.get(ynabTransactionId);
  return s !== undefined && s.bankAmount === undefined;
}

/** Identity of a decision slot — one bank transaction reconciled with one YNAB row. */
function slotOf(d: SyncDecision): string {
  return `${d.ynabTransactionId}:${d.providerKey}`;
}

/**
 * Record a decision, replacing any previous decision for the same slot (so re-deciding a
 * row refreshes it instead of duplicating it). Returns the SAME ref only when the input is
 * unusable. Pure.
 *
 * No same-ref "nothing changed" protocol on purpose: every decision carries a freshly
 * stamped `at`, so a re-record is never byte-identical and such a check could not fire.
 */
export function upsertDecision(
  store: SyncDecisionStore,
  decision: SyncDecision
): SyncDecisionStore {
  if (!isReconciliation(decision)) return store;

  const slot = slotOf(decision);
  return {
    ...store,
    schemaVersion: DECISION_SCHEMA_VERSION,
    decisions: [...(store.decisions ?? []).filter((d) => slotOf(d) !== slot), decision],
  };
}

/**
 * Record an ignore, replacing any previous entry for the same slot. Returns the SAME ref when the
 * input is malformed. Pure.
 */
export function upsertIgnore(store: SyncDecisionStore, entry: IgnoreEntry): SyncDecisionStore {
  if (!isIgnoreEntry(entry)) return store;
  const slot = slotOfIgnore(entry);
  return {
    ...store,
    schemaVersion: DECISION_SCHEMA_VERSION,
    ignored: [...(store.ignored ?? []).filter((e) => slotOfIgnore(e) !== slot), entry],
  };
}

/** Un-ignore: drop the entry for this slot (its `at` is irrelevant). Pure. */
export function removeIgnore(
  store: SyncDecisionStore,
  entry: Omit<IgnoreEntry, 'at'>
): SyncDecisionStore {
  const slot = slotOfIgnore(entry);
  return { ...store, ignored: (store.ignored ?? []).filter((e) => slotOfIgnore(e) !== slot) };
}

/**
 * Drop decisions older than `maxAgeMs` relative to the injected `now`. Entries with an
 * unparseable timestamp are KEPT (dropping them would silently re-offer a reconciled row).
 * Returns the SAME ref when nothing is stale. Pure.
 */
export function pruneDecisions(
  store: SyncDecisionStore,
  maxAgeMs: number,
  now: number
): SyncDecisionStore {
  const fresh = (entry: { at: string }): boolean => {
    const at = Date.parse(entry.at);
    return Number.isNaN(at) || now - at <= maxAgeMs;
  };
  const kept = (store.decisions ?? []).filter(fresh);
  const keptIgnores = (store.ignored ?? []).filter(fresh);
  if (
    kept.length === (store.decisions ?? []).length &&
    keptIgnores.length === (store.ignored ?? []).length
  ) {
    return store;
  }
  return {
    schemaVersion: DECISION_SCHEMA_VERSION,
    decisions: kept,
    ...(store.ignored !== undefined ? { ignored: keptIgnores } : {}),
  };
}

/** An empty store — the starting point for a first capture. */
export function emptyDecisionStore(): SyncDecisionStore {
  return { schemaVersion: DECISION_SCHEMA_VERSION, decisions: [] };
}

/** A decision without its timestamp — the capture layer stamps `at`. */
export type DecisionDraft = Omit<SyncDecision, 'at'>;

/** Just enough of a session to derive its decisions (rows are already triaged by now). */
export type DecidableSession = Pick<SyncSession, 'ynabAccountId' | 'pendingUpdates'>;

/**
 * Every decision a finished session records — the single derivation shared by the import
 * route and the close route, so the two can never drift. A session is "finished" whether it
 * ended by importing or by being closed; both call this with the rows already in their
 * final `reviewStatus`.
 *
 * An IMPORTED pending update is the only thing recorded. It is also the only thing that
 * NEEDS recording: YNAB itself cannot tell us on the next sync that the row was handled.
 *
 * Everything else records nothing HERE, each for its own reason:
 *  - a SKIPPED row (new or pending) — that is an ignore, not a reconciliation; see
 *    {@link ignoresForSession}.
 *  - an IMPORTED new row — it carries an `import_id`, which YNAB DOES persist, so
 *    priority-1 matching recognizes it without our help.
 *  - a `pending` or approved-but-failed row — never decided, or needs a retry. Burying
 *    either would lose work silently.
 *
 * `keyOf` and `milliunitsOf` (`providerKey` / `toMilliunits`) are injected to keep this module
 * free of `matcher.ts` (see the file header). Pure.
 */
export function decisionsForSession(
  session: DecidableSession,
  keyOf: (tx: ProviderTransaction) => string,
  milliunitsOf: (amount: number) => number
): DecisionDraft[] {
  const drafts: DecisionDraft[] = [];

  for (const row of session.pendingUpdates) {
    if (row.reviewStatus !== 'imported' || !row.ynabTransaction?.id) continue;
    drafts.push({
      ynabAccountId: session.ynabAccountId,
      providerKey: keyOf(row.provider),
      ynabTransactionId: row.ynabTransaction.id,
      bankAmount: milliunitsOf(row.provider.amount),
    });
  }

  return drafts;
}

/** An ignore without its timestamp — the capture layer stamps `at`. */
export type IgnoreDraft = Omit<IgnoreEntry, 'at'>;

/** Just enough of a session to derive its ignores. */
export type IgnorableSession = Pick<
  SyncSession,
  'ynabAccountId' | 'newTransactions' | 'pendingUpdates'
>;

/**
 * Every ignore a finished session records: each row the USER Skipped, on either side. Shared by
 * the import route and the close route, exactly like {@link decisionsForSession}.
 *
 * A row the import route marked `skipped` because YNAB refused it as a duplicate import id
 * (`duplicateImportId`) is recorded too, with `reason: 'duplicate_import_id'`. YNAB keeps
 * an import id after its transaction is deleted, so without the record the row would be offered as
 * new on every sync and refused again, with nothing said. Recorded, the next sync holds it under
 * "Ignored", where review says why and Un-ignore puts it back. Pure.
 */
export function ignoresForSession(
  session: IgnorableSession,
  keyOf: (tx: ProviderTransaction) => string,
  milliunitsOf: (amount: number) => number
): IgnoreDraft[] {
  const drafts: IgnoreDraft[] = [];
  const base = (provider: ProviderTransaction): IgnoreDraft => ({
    ynabAccountId: session.ynabAccountId,
    providerKey: keyOf(provider),
    bankAmount: milliunitsOf(provider.amount),
    description: provider.description,
  });

  for (const row of session.newTransactions) {
    if (row.reviewStatus !== 'skipped') continue;
    drafts.push({
      ...base(row.provider),
      ...(row.duplicateImportId ? { reason: 'duplicate_import_id' as const } : {}),
    });
  }
  for (const row of session.pendingUpdates) {
    if (row.reviewStatus !== 'skipped' || !row.ynabTransaction?.id) continue;
    drafts.push({ ...base(row.provider), ynabTransactionId: row.ynabTransaction.id });
  }
  return drafts;
}
