/**
 * What the match tiers compare: the day windows (`MATCH_LOOKBACK_DAYS` and the reaches built
 * on it), what a pending YNAB row is, a bank row's ledger key (`providerKey`), and the pairwise
 * date+amount tests. `matchTransactions` (`match-transactions.ts`) is the only place these
 * decide anything; `transactionsMatch` is also the cleared check of the update builders
 * (`ynab-payloads.ts`). Pure; reaches client bundles (alias in `web/next.config.ts`).
 */
import { ymdWindow } from './calendar.js';
import { isIgnored, isUniquelyKeyed, type DecisionLookup } from './sync-decisions.js';
import { toMilliunits } from './milliunits.js';
import { normalizePayeeName, payeeNamesMatch } from './payee-names.js';
import type { ProviderTransaction, YnabTransaction } from './types.js';

/**
 * Parse a date string and return adjacent dates for fuzzy matching
 * Returns [dayBefore, sameDay, dayAfter] in YYYY-MM-DD format
 *
 * Delegates to `calendar.ts`'s noon-UTC `Date.UTC` arithmetic — no host-timezone-
 * dependent `setDate`/`getDate` involved.
 */
function getDateRange(dateStr: string): string[] {
  return ymdWindow(dateStr, 1);
}

/**
 * Check if two transactions match based on date (±1 day) and amount
 */
export function transactionsMatch(provider: ProviderTransaction, ynab: YnabTransaction): boolean {
  // Convert provider amount to milliunits for comparison
  const providerMilliunits = toMilliunits(provider.amount);

  // Amount must match exactly
  if (providerMilliunits !== ynab.amount) {
    return false;
  }

  // Date must match within ±1 day
  const validDates = getDateRange(provider.date);
  return validDates.includes(ynab.date);
}

/**
 * Check if a YNAB transaction is "pending" (uncleared and no import_id)
 */
export function isPendingTransaction(ynabTx: YnabTransaction): boolean {
  return ynabTx.cleared === 'uncleared' && !ynabTx.import_id;
}

/**
 * Stable identity for a bank transaction across syncs — the key the sync-decisions ledger
 * records reconciliations against. Prefers the provider's own identifier (see
 * `isUniquelyKeyed`, which also screens out stringified-nullish sentinels); falls back to
 * date + amount + normalized description for providers that omit one (some Hapoalim rows).
 *
 * ⚠️ The identifier is qualified by the DATE, because on its own it is not unique: Bank
 * Hapoalim reuses one reference number for every instance of a recurring payment (see
 * `generateImportId`), so an identifier-only key made June's reconciliation indistinguishable
 * from September's row — three monthly entries in one ledger were all keyed `4000505`.
 * The amount is deliberately left out: on a pending row, correcting the amount to bank truth is
 * exactly what the reconciliation DID, so keying on it would fork the entry it just wrote.
 *
 * Neither form is unique: Hapoalim puts one reference on several same-day rows (two payments
 * to one payee differing only in amount), and the fallback collapses two identical charges. The key
 * alone therefore must never decide WHICH bank row owns a reconciled YNAB row — letting the first
 * one in fetch order claim it silently swallowed the other (fixed 2026-09-27). Ledger entries
 * therefore also record `bankAmount` (see `SyncDecision`); priority 1.5 handles the older,
 * key-only entries.
 */
export function providerKey(tx: ProviderTransaction): string {
  if (isUniquelyKeyed(tx)) return `${tx.identifier.trim()}|${tx.date}`;
  return `${tx.date}|${tx.amount}|${normalizePayeeName(tx.description)}`;
}

/**
 * Get a date range of ±N days around a date string.
 *
 * Delegates to `calendar.ts`'s noon-UTC `Date.UTC` arithmetic — no host-timezone-
 * dependent `setDate`/`getDate` involved.
 */
export function getWideDateRange(dateStr: string, days: number): string[] {
  return ymdWindow(dateStr, days);
}

/**
 * The ±N-day window of the pending, placeholder and legacy-id tiers (bank posting lag). The
 * schedule-merge tier reaches further — see `SCHEDULE_MATCH_DRIFT_DAYS` / `HISTORY_LOOKBACK_DAYS`.
 */
export const MATCH_LOOKBACK_DAYS = 3;

/**
 * How far a YNAB row that MERGED one of our imports (`matched_transaction_id` set, no import_id)
 * may sit from the bank date. YNAB auto-matches an import to a scheduled occurrence up to about
 * 10 days away, and the visible row keeps the SCHEDULE's date, not the bank's — e.g. a monthly
 * subscription scheduled on the 27th absorbs a charge posted on the 23rd.
 */
export const SCHEDULE_MATCH_DRIFT_DAYS = 10;

/**
 * How far before the fetch window `run-account-sync` reads YNAB history: the widest tier's reach,
 * or a YNAB row just before the window that a tier would claim is never seen and its bank row is
 * re-created as a duplicate. Only the before side needs it — the fetch has no upper bound.
 */
export const HISTORY_LOOKBACK_DAYS = Math.max(MATCH_LOOKBACK_DAYS, SCHEDULE_MATCH_DRIFT_DAYS);

/**
 * How far a LEGACY identifier-only import id may name a YNAB row (see
 * `ImportIdCandidates.legacy`). A different question from `MATCH_LOOKBACK_DAYS` — that one is bank
 * posting lag, this one is "how far can a row we created ourselves drift from its bank date?",
 * whose honest answer is ~0 plus whatever the user edited by hand.
 *
 * It is defined as the same number rather than a free-floating one because of a real constraint:
 * it must stay within `HISTORY_LOOKBACK_DAYS` (how far before the window `run-account-sync` reads
 * YNAB history), or it would look for rows that were never fetched. Widening it is what re-opens the
 * cross-month false match (a weekly recurring reference collides at 7), so keep it ≤ that bound.
 */
export const LEGACY_IMPORT_ID_MAX_DRIFT_DAYS = MATCH_LOOKBACK_DAYS;

/**
 * Check if a provider transaction matches a pending YNAB transaction.
 * Uses wider date tolerance (±MATCH_LOOKBACK_DAYS (3) days) and exact amount.
 */
export function pendingTransactionsMatch(
  provider: ProviderTransaction,
  ynab: YnabTransaction
): boolean {
  const providerMilliunits = toMilliunits(provider.amount);
  if (providerMilliunits !== ynab.amount) return false;

  const validDates = getWideDateRange(provider.date, MATCH_LOOKBACK_DAYS);
  return validDates.includes(ynab.date);
}

/**
 * How far, in milliunits, the same-payee fuzzy tier (priority 5) lets a pending YNAB row's amount
 * be from the bank's: 400 ILS. Wide enough for a monthly payment the user scheduled at an amount
 * the bank has since changed (a mortgage instalment after a rate or index change). The width is
 * safe only because `pendingFuzzyPayeeTier` never guesses: it claims a row only when exactly one
 * YNAB row and exactly one bank row are within reach (DECISIONS #153).
 */
export const FUZZY_PAYEE_AMOUNT_TOLERANCE = 400_000;

/**
 * Check if a provider transaction fuzzy-matches a pending YNAB transaction.
 * Uses ±MATCH_LOOKBACK_DAYS (3) day date tolerance, ±FUZZY_PAYEE_AMOUNT_TOLERANCE (400 ILS)
 * amount tolerance in the same direction (a ₪0 YNAB row matches either), and requires payee
 * name match.
 */
export function fuzzyPendingMatch(provider: ProviderTransaction, ynab: YnabTransaction): boolean {
  // Payee name must match
  if (!payeeNamesMatch(provider.description, ynab.payee_name)) return false;

  const providerMilliunits = toMilliunits(provider.amount);
  // Same direction: at 400 ILS a refund would otherwise reach the charge it reverses. A ₪0 row
  // is an estimate with no direction, so either sign may claim it (`transferPlaceholderTier`'s rule).
  if (ynab.amount !== 0 && Math.sign(providerMilliunits) !== Math.sign(ynab.amount)) return false;
  if (Math.abs(providerMilliunits - ynab.amount) > FUZZY_PAYEE_AMOUNT_TOLERANCE) return false;

  // Date within ±MATCH_LOOKBACK_DAYS (3) days
  const validDates = getWideDateRange(provider.date, MATCH_LOOKBACK_DAYS);
  return validDates.includes(ynab.date);
}

/**
 * Did the user ignore this bank row (Skip in an earlier finished review)? Pass the YNAB row's id
 * for a PENDING match. The ONE predicate `createSyncSession`'s partition and `run-account-sync`'s
 * progress counts share, so the "Review N" the sync screen shows is what review will list.
 */
export function isIgnoredBankRow(
  ignores: DecisionLookup | undefined,
  ynabAccountId: string,
  tx: ProviderTransaction,
  ynabTransactionId?: string
): boolean {
  return (
    ignores !== undefined &&
    isIgnored(ignores, ynabAccountId, providerKey(tx), toMilliunits(tx.amount), ynabTransactionId)
  );
}
