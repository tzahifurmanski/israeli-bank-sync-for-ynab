/**
 * YNAB `import_id`s: the one we write (`generateImportId`), the assembly rule it shares with
 * the restatement-repair tier (`buildImportId`), the amount an id encodes (`importIdAmount`), and
 * every string that may already name a bank row in YNAB, legacy forms included
 * (`importIdCandidates`, `LEGACY_IMPORT_ID_CODES`). Pure; reaches client bundles (alias in
 * `web/next.config.ts`).
 */
import { isUniquelyKeyed } from './sync-decisions.js';
import { toMilliunits } from './milliunits.js';
import type { ProviderTransaction } from './types.js';

/** YNAB's hard cap on `import_id`. */
const IMPORT_ID_MAX_LENGTH = 36;

/**
 * How much of the provider key the id may spend. Caps the prefix at `ys:xxxxxxxx:` (12) so the
 * date and amount always fit, whatever the provider is called: every provider the scraper
 * library knows (`CREDENTIAL_FIELDS`) is still distinct under this slice, and it is a no-op for
 * the six the app syncs (`SYNC_PROVIDERS`: hapoalim, oneZero, max, visaCal, isracard, amex).
 */
const IMPORT_ID_PROVIDER_SEGMENT_MAX = 8;

/** `2026-08-05` → `260805`. */
function compactYmd(ymd: string): string {
  return ymd.slice(2, 10).replace(/-/g, '');
}

/**
 * Generate a YNAB `import_id` — unique per TRANSACTION, capped at 36 chars.
 *
 * Format: `ys:<provider>:<yymmdd>.<identifier tail>.<milliunits>`
 * e.g. `ys:hapoalim:260805.40000404.-1187420`
 *
 * ⚠️ The identifier ALONE is not an identity. Bank Hapoalim's `identifier` is the bank's
 * reference number, which for a recurring payment is a stable counterparty/agreement code, not a
 * per-transaction id: `40000101` is ביטוח רכב EVERY month, `400202` a utility bill every month,
 * and `7103`/`7105` are literally the card numbers of the monthly card payments. The same fetch
 * can also carry one reference on two different rows (`40000404`, two same-payee rows on 2026-08-05).
 * Under the old identifier-only id, YNAB reserved the string on the first create and refused
 * every later instance as a `duplicate_import_id` — the import route marked the row `skipped`,
 * nothing durable recorded it, and the next sync offered it again, forever. Those transactions
 * never reached the budget.
 *
 * `identifier | date | amount` is the identity `run-account-sync`'s cross-window dedup already
 * uses; this makes the import id agree with it.
 *
 * Only these three fields feed the id, and that is load-bearing: the id must be byte-identical on
 * every sync for the same row or a later run creates a second copy. Description and memo are
 * deliberately excluded — a provider may re-word either between fetches.
 *
 * Truncation only ever shortens the identifier tail, from the LEFT (last N chars, as before) —
 * the date and the amount are never cut. The tail is dropped entirely when there is no room for
 * it, which needs a provider name far longer than any in use.
 */
export function generateImportId(tx: ProviderTransaction, provider: string): string | undefined {
  // `isUniquelyKeyed` also screens the stringified-nullish sentinels ("undefined"/"null") that a
  // `String(maybeUndefined)` upstream can produce — a truthy string that would otherwise become
  // ONE shared id for every identifier-less row of that provider.
  if (!isUniquelyKeyed(tx)) return undefined;
  return buildImportId(tx.identifier.trim(), provider, tx.date, String(toMilliunits(tx.amount)));
}

/**
 * The id-assembly rule itself, with the amount passed in rather than read off the row.
 *
 * The restatement-repair tier calls it with the amount a YNAB row's id was WRITTEN with, so it can
 * ask "is this the id we would have produced for this bank row back then?" — an exact string
 * comparison. That matters because the identifier tail is truncated to whatever the amount leaves
 * room for: a plain suffix test would let identifier `1234` claim a row whose id encodes `234`.
 */
export function buildImportId(
  identifier: string,
  provider: string,
  ymd: string,
  amount: string
): string | undefined {
  const prefix = `ys:${provider.slice(0, IMPORT_ID_PROVIDER_SEGMENT_MAX)}:`;
  const day = compactYmd(ymd);
  const room = IMPORT_ID_MAX_LENGTH - prefix.length - day.length - amount.length - 2; // two dots
  const tail = room > 0 ? identifier.slice(-room) : '';
  const id = tail ? `${prefix}${day}.${tail}.${amount}` : `${prefix}${day}.${amount}`;
  // Dropping the tail is not always enough: the amount is never truncated (a cut amount would be
  // a WRONG amount), so an absurd one — 18+ digits, i.e. ~₪100 trillion, reachable only from a
  // malformed scraper response — still overflows. Give up rather than emit an id YNAB will
  // reject: both callers already treat `undefined` as "create without an import_id".
  return id.length <= IMPORT_ID_MAX_LENGTH ? id : undefined;
}

/**
 * The old identifier-only form, `ys:<provider>:<last-N-of-identifier>` — what every row this app
 * imported before 2026-09-10 carries in YNAB. Still a MATCH candidate (see
 * `importIdCandidates`); never written again.
 */
function legacyImportId(identifier: string, provider: string): string {
  const prefix = `ys:${provider}:`;
  const maxIdLength = IMPORT_ID_MAX_LENGTH - prefix.length;
  return `${prefix}${identifier.length > maxIdLength ? identifier.slice(-maxIdLength) : identifier}`;
}

const IMPORT_ID_SHAPE = /^ys:[^:]+:\d{6}\.[^.]+\.(-?\d+)$/;

/**
 * The amount encoded in an id `generateImportId` wrote, or `undefined` for any other string — a
 * legacy identifier-only id, a hand-written id, or the tail-less form (whose only identity is
 * provider + day, far too weak to match on).
 *
 * Exists for the restatement-repair tier, which feeds it back to `buildImportId` to ask "is this
 * the id we would have written for this bank row at that amount?".
 */
export function importIdAmount(importId: string): string | undefined {
  return IMPORT_ID_SHAPE.exec(importId)?.[1];
}

/**
 * Import-id prefixes the RETIRED per-account scripts wrote, keyed by this pipeline's provider
 * string. `onezr`: the retired `create-onezero-session.ts` wrote `` `ys:onezr:${id}`.slice(0, 36) ``
 * (first-36) in its transfer-import path. `isrcrd`: the retired `create-isracard-session.ts`
 * used the standard last-N `generateImportId` under the short provider code. Both are covered
 * by the same first-36 bridge below only because Isracard identifiers (`voucherNumberRatz`, a
 * short number) never reach the truncation length — the two forms are byte-identical for them.
 * Real YNAB data carries both forms, so the import_id tier must check both to bridge rows
 * imported before the pipeline existed.
 */
export const LEGACY_IMPORT_ID_CODES: Readonly<Record<string, readonly string[]>> = {
  oneZero: ['onezr'],
  isracard: ['isrcrd'],
};

/**
 * Every import_id string that could identify this ROW in YNAB, split by how far it may be
 * trusted. Exact strings only — no suffix heuristics, no partial matching.
 */
export interface ImportIdCandidates {
  /**
   * The current form (`generateImportId`). A hit needs NO date guard: the date is inside the id,
   * so it cannot name a different month's transaction — and it keeps matching however far the
   * user later moves the row in YNAB, because editing a row does not rewrite its import_id.
   */
  exact: string | undefined;
  /**
   * Identifier-only forms written before the current format: this pipeline's own
   * `ys:<provider>:<identifier>` (LAST-N truncation) plus the retired scripts' `ys:<code>:`
   * forms (FIRST-36 truncation, `LEGACY_IMPORT_ID_CODES`).
   *
   * ⚠️ A hit here is only trusted within `LEGACY_IMPORT_ID_MAX_DRIFT_DAYS` of the bank row's date. A
   * recurring Hapoalim reference is reused every month, so an unguarded legacy hit lets THIS
   * month's row claim LAST month's YNAB row — the row is then classified `matched` and silently
   * never offered, never imported. The same transaction always shares a date, so the guard costs
   * nothing legitimate.
   */
  legacy: string[];
}

export function importIdCandidates(tx: ProviderTransaction, provider: string): ImportIdCandidates {
  // The real precondition, checked once: `generateImportId` returns a string iff this holds, and
  // narrowing here is what lets the legacy forms read `tx.identifier` below.
  if (!isUniquelyKeyed(tx)) return { exact: undefined, legacy: [] };
  const exact = generateImportId(tx, provider);
  const id = tx.identifier.trim();
  const codes = LEGACY_IMPORT_ID_CODES[provider] ?? [];
  return {
    exact,
    legacy: [
      legacyImportId(id, provider),
      ...codes.map((code) => `ys:${code}:${id}`.slice(0, IMPORT_ID_MAX_LENGTH)),
    ],
  };
}
