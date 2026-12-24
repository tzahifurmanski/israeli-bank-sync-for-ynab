/**
 * The match tiers, one function each. `matchTransactions` (`match-transactions.ts`) holds their
 * ORDER, in one screen: read it there first.
 *
 * A tier only looks. It gets one bank row (`MatchRow`) and the run's state (`MatchState`) and
 * answers with the YNAB row it claims and how (`Claim`), or `undefined` to let the next tier try.
 * It never writes the claimed set: `matchTransactions` applies a claim, and the reservation of
 * exact import ids (`reserveExactImportIds`, DECISIONS #70) runs before any tier. So within one
 * row every tier sees the same claimed set, and a tier's answer cannot depend on another's.
 *
 * A new tier is a function here plus one line in the pass it belongs to, and a permutation test
 * (DECISIONS #70). Pure; reaches client bundles (alias in `web/next.config.ts`).
 */
import type { DateWindow } from './sync-windows.js';
import {
  isSettled,
  isSettledWithOther,
  isKeyOnlySettlement,
  isUniquelyKeyed,
  type DecisionLookup,
} from './sync-decisions.js';
import { isSplitTransaction } from './splits.js';
import { toMilliunits } from './milliunits.js';
import { payeeNamesMatch } from './payee-names.js';
import { buildImportId, importIdAmount, importIdCandidates } from './import-id.js';
import {
  fuzzyPendingMatch,
  getWideDateRange,
  isPendingTransaction,
  LEGACY_IMPORT_ID_MAX_DRIFT_DAYS,
  MATCH_LOOKBACK_DAYS,
  pendingTransactionsMatch,
  providerKey,
  SCHEDULE_MATCH_DRIFT_DAYS,
  transactionsMatch,
} from './match-criteria.js';
import type { ProviderTransaction, ResolvedRowDirective, YnabTransaction } from './types.js';

/** One run's inputs and indexes, built once by `matchTransactions` before any tier runs. */
export interface MatchState {
  /** The account's provider key (`MatchOptions.provider`). */
  readonly provider: string;
  readonly ynabTransactions: readonly YnabTransaction[];
  /** The sync-decisions ledger (`MatchOptions.decisions`, else the empty lookup). */
  readonly settled: DecisionLookup;
  readonly directives: ReadonlyMap<ProviderTransaction, ResolvedRowDirective> | undefined;
  /**
   * Every YNAB row bucketed by its own import_id, built once so the import-id tiers are
   * O(providerRows + ynabRows) instead of a `.find()` scan of `ynabTransactions` per provider row.
   * Bucket order preserves `ynabTransactions` input order (ties keep input order).
   */
  readonly byImportId: ReadonlyMap<string, readonly YnabTransaction[]>;
  /**
   * How many FETCHED rows share each ledger key. A ledger entry written before `bankAmount`
   * existed names only the key, and the key is shared by same-reference same-day siblings (see
   * `providerKey`) — priority 1.5 needs this count to know when such an entry is ambiguous.
   * Every `isSettledWithOther` check also reads it as the set of keys in this fetch: an owner
   * with no bank identifier that is missing from it has posted under a new key and no longer
   * holds its YNAB row.
   */
  readonly keyCounts: ReadonlyMap<string, number>;
  /** By POSITION in the fetch: the YNAB row each bank row's exact import id reserved, if any. */
  readonly reservedExact: readonly (YnabTransaction | undefined)[];
  /** Ids of the YNAB rows already claimed. Only `matchTransactions` writes it. */
  readonly claimed: ReadonlySet<string>;
  /** Windows actually fetched in a partial or windows-limited run; fallback keys outside them are not released. */
  readonly fetchedWindows?: readonly DateWindow[];
}

/** Pass 2's state: also every row pass 1 left, which two tiers count as rival claimants. */
export interface Pass2State extends MatchState {
  readonly pass2Rows: readonly ProviderTransaction[];
}

/** A bank row as every tier sees it, computed once. */
export interface MatchRow {
  readonly tx: ProviderTransaction;
  /** Its position in the fetch (`MatchState.reservedExact` is indexed by it). */
  readonly index: number;
  /** Its ledger key (`providerKey`). */
  readonly key: string;
  /** Its amount in milliunits. */
  readonly amount: number;
  /** The amount the ledger compares, or none (`tieBreakOf`). */
  readonly tieBreak: number | undefined;
}

/** A tier's answer: this YNAB row is the bank row's, as a match or as a pending update. */
export interface Claim {
  readonly ynab: YnabTransaction;
  readonly as: 'matched' | 'pending';
}

export type Tier<S extends MatchState = MatchState> = (
  row: MatchRow,
  state: S
) => Claim | undefined;

export function matchRow(
  tx: ProviderTransaction,
  index: number,
  keyCounts: ReadonlyMap<string, number>
): MatchRow {
  const key = providerKey(tx);
  const amount = toMilliunits(tx.amount);
  return { tx, index, key, amount, tieBreak: tieBreakOf(keyCounts, key, amount) };
}

/** The amount the ledger should compare: only when a sibling shares the key in this fetch.
 *  With none there is no tie to break, and comparing it anyway would disown a row whose amount
 *  the provider RESTATED after reconciliation (a foreign-currency charge settling). */
function tieBreakOf(
  keyCounts: ReadonlyMap<string, number>,
  key: string,
  amount: number
): number | undefined {
  return keyCounts.get(key) === 1 ? undefined : amount;
}

const asMatched = (ynab: YnabTransaction | undefined): Claim | undefined =>
  ynab && { ynab, as: 'matched' };
const asPending = (ynab: YnabTransaction | undefined): Claim | undefined =>
  ynab && { ynab, as: 'pending' };

/**
 * Not claimed in this run, and not held by the ledger for a DIFFERENT bank row
 * (`isSettledWithOther`) — the guard every date+amount, payee and placeholder tier opens with.
 */
function isFreeFor(ynabTx: YnabTransaction, row: MatchRow, state: MatchState): boolean {
  return (
    !state.claimed.has(ynabTx.id) &&
    !isSettledWithOther(
      state.settled,
      ynabTx.id,
      row.key,
      row.tieBreak,
      state.keyCounts,
      state.fetchedWindows
    )
  );
}

/**
 * An import_id match normally means "already imported, nothing to do" — but YNAB can silently
 * accept a create whose category could not actually be applied and leave the row Uncategorized.
 * For example, an import carried YNAB's unassignable "Split" pseudo-category as a plain
 * categoryId; YNAB accepted the create and left the row Uncategorized in the budget. Because
 * the match happens at priority 1, before any other check runs, such a row could never
 * resurface for the user to fix on any future sync — so re-offer it as a pending update (an editable review row the user can
 * categorize or split), under four guards:
 *
 * 1. STRICT `=== null` — never `isUnassignableCategory`, never a `category_name` string
 *    compare. A split's PARENT transaction carries a real-but-unassignable pseudo-category id
 *    (handled separately via `categoryLocked`/`isLockedSplit`, splits.ts), never a bare `null`,
 *    so this check leaves a split alone without needing to know splits exist. A string compare
 *    against "Uncategorized" would break the moment YNAB localizes that label, or a user names
 *    a real category "Uncategorized".
 * 2. Exclude transfers (`transfer_account_id` set). A YNAB transfer legitimately has no
 *    category, and this app creates transfers WITH an import_id — without this guard, every
 *    transfer we ever imported would be re-offered for "categorization", forever.
 * 3. Exclude an already-SETTLED pair (`isSettled`, same ledger priority 1.5 uses below). Once
 *    the user has decided — imported the fix, or deliberately rejected it, via the
 *    pendingUpdates path — that decision must stick, or a row the user chose to leave
 *    uncategorized comes back on every single sync, forever.
 * 4. Exclude a split parent (`isSplitTransaction`): its sub-categories ARE its categorization;
 *    the pending path handles it via `categoryLocked`. Belt-and-suspenders alongside guard
 *    1 — a real split parent's own `category_id` is never a bare `null` in production, but
 *    nothing here should rely on that holding forever.
 *
 * Shared by priority 1 and the pass-2 restatement and legacy tiers so they can never disagree
 * about what an import_id match means.
 */
function importIdClaim(row: MatchRow, ynabTx: YnabTransaction, state: MatchState): Claim {
  const reoffer =
    ynabTx.category_id === null &&
    !ynabTx.transfer_account_id &&
    !isSplitTransaction(ynabTx) &&
    !isSettled(state.settled, ynabTx.id, row.key, row.tieBreak);
  return { ynab: ynabTx, as: reoffer ? 'pending' : 'matched' };
}

/**
 * First unclaimed YNAB row carrying one of these LEGACY (identifier-only) import ids, dated
 * within `LEGACY_IMPORT_ID_MAX_DRIFT_DAYS` of the bank row and satisfying `alsoMatches`.
 *
 * ⚠️ The `alsoMatches` parameter is why this runs in two passes, and it is load-bearing. A
 * legacy id names only the identifier, and Hapoalim puts one identifier on several rows — a
 * same-payee pair can be two rows, one reference, one day, differing only in amount, with
 * just ONE of them in YNAB. Accepting on date alone therefore hands the YNAB row to whichever bank row
 * the fetch happened to return first: the other is classified `matched` and silently never
 * offered, while the rightful owner falls through to `new` and is created a SECOND time. So
 * pass 1 additionally requires the amount to agree, and only pass 2 — once every exact-amount
 * claimant has taken its row — accepts a legacy id on date alone, which is what still bridges a
 * row whose amount the user edited in YNAB. Same reasoning, and the same fix, as the
 * restatement tier's pass-2 placement.
 */
function findLegacyImportIdMatch(
  state: MatchState,
  legacy: readonly string[],
  ymd: string,
  alsoMatches: (ynabTx: YnabTransaction) => boolean
): YnabTransaction | undefined {
  if (legacy.length === 0) return undefined;
  const nearby = getWideDateRange(ymd, LEGACY_IMPORT_ID_MAX_DRIFT_DAYS);
  for (const candidate of legacy) {
    const hit = state.byImportId
      .get(candidate)
      ?.find(
        (ynabTx) =>
          !state.claimed.has(ynabTx.id) && nearby.includes(ynabTx.date) && alsoMatches(ynabTx)
      );
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Priority 1: Match by import_id (exact) — every string that could identify this row in
 * YNAB (current `ys:<provider>:` form + the retired scripts' legacy `ys:<code>:` forms,
 * see `importIdCandidates`). `!claimed.has(...)` matters here too (unlike the other
 * tiers' comments, which call it out explicitly): two provider rows can carry the SAME
 * identifier (e.g. a re-fetch, or a provider that recycles ids across statements), and
 * without this guard both would "match" the one YNAB row that carries it.
 *
 * History: until 2026-09-02, `generateImportId` defaulted its `provider` param to
 * `'bank'`, so this tier compared against `ys:bank:<id>` while every writer
 * (`toYnabTransactions`/`toYnabTransferTransactions`) emits `ys:<provider>:<id>` — the tier
 * was DEAD in production since day one, and every row silently fell through to the
 * date+amount tiers below. `options.provider` (required, no default) is the fix.
 *
 * Looks up `byImportId` by each candidate in order, taking the first unclaimed entry in its
 * bucket: "first unclaimed YNAB row whose import_id is any candidate, in candidate order
 * then input order".
 *
 * The EXACT id was already claimed for this row by `reserveExactImportIds`, before any row
 * reached any tier (see there for why). The match is still TAKEN here, at this row's turn, so
 * the order of `matchedTransactions`/`pendingMatches` is unchanged for inputs that reservation
 * never touched.
 */
export function importIdTier(row: MatchRow, state: MatchState): Claim | undefined {
  const match =
    state.reservedExact[row.index] ??
    // Pass 1 takes a legacy id only when the AMOUNT agrees too — see `findLegacyImportIdMatch`.
    findLegacyImportIdMatch(
      state,
      importIdCandidates(row.tx, state.provider).legacy,
      row.tx.date,
      (ynabTx) => ynabTx.amount === row.amount
    );
  return match && importIdClaim(row, match, state);
}

/**
 * Priority 1.5: Already reconciled with this YNAB row in an earlier review (we imported
 * the update onto it). Nothing is left to do → it is a MATCH, not a pending update.
 * This is the only durable record: YNAB cannot carry one for us.
 *
 * A key-only (pre-`bankAmount`) entry cannot tell same-key siblings apart — see
 * `SyncDecision.bankAmount` — so when siblings share the key it is accepted only for the
 * bank row whose amount the YNAB row already reads. Otherwise both reach review.
 */
export function ledgerTier(row: MatchRow, state: MatchState): Claim | undefined {
  return asMatched(
    state.ynabTransactions.find(
      (ynabTx) =>
        !state.claimed.has(ynabTx.id) &&
        isSettled(state.settled, ynabTx.id, row.key, row.tieBreak) &&
        (!isKeyOnlySettlement(state.settled, ynabTx.id) ||
          state.keyCounts.get(row.key) === 1 ||
          ynabTx.amount === row.amount)
    )
  );
}

/**
 * Priority 2: Match by date (±1 day) + exact amount against cleared transactions.
 * `isSettledWithOther` here too: a reconciled row is imported `cleared`
 * (`withClearedWhenBankTruth`), so an unrelated same-amount row must not take it here.
 * This is also the tier that gives a posted card charge back the row its pending self was
 * reconciled with (the ledger releases it once the pending owner is gone; DECISIONS #104).
 */
export function clearedDateAmountTier(row: MatchRow, state: MatchState): Claim | undefined {
  return asMatched(
    state.ynabTransactions.find(
      (ynabTx) =>
        isFreeFor(ynabTx, row, state) &&
        !isPendingTransaction(ynabTx) &&
        transactionsMatch(row.tx, ynabTx)
    )
  );
}

/** Priority 3: Match by date (±1 day) + exact amount against pending transactions. */
export function pendingDateAmountTier(row: MatchRow, state: MatchState): Claim | undefined {
  return asPending(
    state.ynabTransactions.find(
      (ynabTx) =>
        isFreeFor(ynabTx, row, state) &&
        isPendingTransaction(ynabTx) &&
        transactionsMatch(row.tx, ynabTx)
    )
  );
}

/**
 * Priority 3.25: restatement repair — the row we already created, whose amount the provider
 * has since re-stated (a foreign-currency card charge settling at its final amount). Its
 * import_id embeds the OLD amount, so priority 1 cannot see it, and priorities 2–5 all
 * compare amounts. Rebuilding the id at the YNAB row's own amount is what keeps this change
 * from creating a second copy of such a row.
 *
 * Runs in PASS 2 on purpose. Two rows can share provider + day + identifier and differ only
 * in amount (a same-payee pair), and in pass 1 whichever came first would claim the
 * other's YNAB row, leaving the rightful owner to be re-created as a duplicate. By pass 2
 * every exact-id match has already claimed its row, so only a genuinely unclaimed one is
 * left here.
 */
export function restatementRepairTier(row: MatchRow, state: Pass2State): Claim | undefined {
  const { tx } = row;
  if (!isUniquelyKeyed(tx)) return undefined;
  const identifier = tx.identifier.trim();
  const restated = state.ynabTransactions.find((ynabTx) => {
    if (state.claimed.has(ynabTx.id) || ynabTx.import_id === null) return false;
    const amount = importIdAmount(ynabTx.import_id);
    // Rebuild the id this row WOULD have carried at the YNAB row's OWN amount and compare it
    // whole. Comparing a prefix cannot work — how much of the identifier fits depends on the
    // amount's width — and a bare identifier-suffix test would let `1234` claim a row
    // encoding `234`.
    return (
      amount !== undefined &&
      buildImportId(identifier, state.provider, tx.date, amount) === ynabTx.import_id
    );
  });
  if (!restated) return undefined;
  // ⚠️ Being in pass 2 is NOT enough on its own. It protects the rightful owner only while
  // that owner won its row back in pass 1 — and the case this tier exists for is precisely
  // the one where it did not, because ITS amount is the one that moved. With a sibling
  // sharing the identifier and the date (a same-payee pair), both rows reach here
  // unclaimed and BOTH reproduce the candidate's id byte-for-byte, since the amount is read
  // off the candidate rather than off the bank row. Claiming then would silently classify
  // the sibling `matched` — never offered again — and send the real owner to `new` as a
  // duplicate, decided by iteration order.
  //
  // There is no honest way to tell them apart, so don't guess: when more than one unmatched
  // row could have written this id, decline and let both fall through to review. A row the
  // user can see is always better than one silently swallowed.
  const encoded = importIdAmount(restated.import_id!)!;
  const claimants = state.pass2Rows.filter(
    (other) =>
      isUniquelyKeyed(other) &&
      buildImportId(other.identifier.trim(), state.provider, other.date, encoded) ===
        restated.import_id
  );
  return claimants.length === 1 ? importIdClaim(row, restated, state) : undefined;
}

/**
 * Priority 3.3: a LEGACY identifier-only id, now accepted on date alone. This is the half of
 * the legacy bridge that tolerates a row whose amount the user edited in YNAB; it waits until
 * here so that every bank row able to claim its YNAB row on an exact amount already has —
 * see `findLegacyImportIdMatch`.
 */
export function legacyIdDateOnlyTier(row: MatchRow, state: MatchState): Claim | undefined {
  const legacyDrifted = findLegacyImportIdMatch(
    state,
    importIdCandidates(row.tx, state.provider).legacy,
    row.tx.date,
    () => true
  );
  return legacyDrifted && importIdClaim(row, legacyDrifted, state);
}

/**
 * Priority 3.5: rule-classified transfer → the pending YNAB transfer PLACEHOLDER for the
 * same target account. A user-created placeholder (typically a monthly scheduled transfer,
 * e.g. the Hapoalim → Max card payment) carries an ESTIMATED amount and an English
 * "Transfer : <account>" payee, so no other tier can ever see it — the bank row used to
 * land as NEW and importing it doubled the placeholder. Target-account identity + direction
 * + a ±MATCH_LOOKBACK_DAYS (3d) window is the whole signal (deliberately NO amount
 * tolerance — the estimate can be arbitrarily far off; importing the match is what
 * corrects amount/date to bank truth).
 */
export function transferPlaceholderTier(row: MatchRow, state: MatchState): Claim | undefined {
  const directive = state.directives?.get(row.tx);
  if (directive?.kind !== 'transfer') return undefined;
  const providerSign = Math.sign(row.amount);
  // Same direction — except a ZERO-amount placeholder, which has no direction to
  // disagree with and must match either sign (the common case: the user's monthly
  // scheduled transfers all carry a ₪0 estimate, and Math.sign(0) equals neither ±1 —
  // a strict same-sign check silently excluded every one of them; found 2026-09-02).
  const matchesDirection = (amount: number): boolean =>
    amount === 0 || Math.sign(amount) === providerSign;
  const transferDates = getWideDateRange(row.tx.date, MATCH_LOOKBACK_DAYS);
  return asPending(
    state.ynabTransactions.find(
      (ynabTx) =>
        isFreeFor(ynabTx, row, state) &&
        isPendingTransaction(ynabTx) &&
        ynabTx.transfer_account_id === directive.transferAccountId &&
        matchesDirection(ynabTx.amount) &&
        transferDates.includes(ynabTx.date)
    )
  );
}

/** Priority 4 (Tier 1): Payee match + exact amount + date ±MATCH_LOOKBACK_DAYS (3) days. */
export function pendingPayeeTier(row: MatchRow, state: MatchState): Claim | undefined {
  return asPending(
    state.ynabTransactions.find(
      (ynabTx) =>
        isFreeFor(ynabTx, row, state) &&
        isPendingTransaction(ynabTx) &&
        pendingTransactionsMatch(row.tx, ynabTx) &&
        payeeNamesMatch(row.tx.description, ynabTx.payee_name)
    )
  );
}

/**
 * Priority 5 (Tier 2): Payee match + amount ±FUZZY_PAYEE_AMOUNT_TOLERANCE (400 ILS) + date
 * ±MATCH_LOOKBACK_DAYS (3) days — a monthly payment the user scheduled at an amount the bank has
 * since changed.
 *
 * Never a guess (DECISIONS #153), the schedule-merged tier's rule: it claims only when exactly one
 * YNAB row is within reach of this bank row, and no other pass-2 bank row reaches that YNAB row.
 * At 400 ILS two charges from one merchant within three days are common, and the claim rewrites
 * the YNAB row to the bank's date and amount; claimed in fetch order, one charge could take the
 * other's row, or the row an exact-amount sibling would claim at priority 4 a turn later.
 */
export function pendingFuzzyPayeeTier(row: MatchRow, state: Pass2State): Claim | undefined {
  const candidates = state.ynabTransactions.filter(
    (ynabTx) =>
      isFreeFor(ynabTx, row, state) &&
      isPendingTransaction(ynabTx) &&
      fuzzyPendingMatch(row.tx, ynabTx)
  );
  if (candidates.length !== 1) return undefined;
  const [only] = candidates as [YnabTransaction];
  // Conservative on purpose, as in `scheduleMergedTier`: counts every pass-2 row, including ones
  // an earlier tier has already placed. A spurious decline only costs a row in review.
  const claimants = state.pass2Rows.filter((other) => fuzzyPendingMatch(other, only));
  return claimants.length === 1 ? asPending(only) : undefined;
}

/** Could this YNAB row be the one YNAB merged `providerTx`'s import into? (Priority 5.5.) */
function isScheduleMergeOf(ynabTx: YnabTransaction, providerTx: ProviderTransaction): boolean {
  return (
    Boolean(ynabTx.matched_transaction_id) &&
    !ynabTx.import_id &&
    ynabTx.amount === toMilliunits(providerTx.amount) &&
    getWideDateRange(providerTx.date, SCHEDULE_MATCH_DRIFT_DAYS).includes(ynabTx.date)
  );
}

/**
 * Priority 5.5: a row YNAB MERGED one of our imports into — typically a scheduled occurrence
 * the import auto-matched. The visible row keeps the SCHEDULE's date (up to
 * SCHEDULE_MATCH_DRIFT_DAYS off) and has no import_id, because the hidden imported row carries
 * ours and the list endpoint never returns it. So priority 1 cannot see it, and the ±1-day
 * tiers miss it: when a subscription scheduled on the 27th absorbed a charge posted on the
 * 23rd, the charge came back as `new` on every sync while re-importing it only ever
 * produced a `duplicate_import_id`.
 *
 * Exact amount only, and never a guess: with two candidate rows, or two bank rows that could
 * each have been the merged one, both fall through to review — the restatement tier's rule.
 */
export function scheduleMergedTier(row: MatchRow, state: Pass2State): Claim | undefined {
  const candidates = state.ynabTransactions.filter(
    (ynabTx) => isFreeFor(ynabTx, row, state) && isScheduleMergeOf(ynabTx, row.tx)
  );
  if (candidates.length !== 1) return undefined;
  const [only] = candidates as [YnabTransaction];
  // Conservative on purpose: counts every pass-2 row, including ones an earlier tier has
  // already placed. A spurious decline only costs a row in review; a wrong claim hides one.
  const claimants = state.pass2Rows.filter((other) => isScheduleMergeOf(only, other));
  return claimants.length === 1 ? asMatched(only) : undefined;
}
