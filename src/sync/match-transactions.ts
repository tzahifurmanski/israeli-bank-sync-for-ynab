/**
 * `matchTransactions`: which fetched bank rows are already in YNAB (matched), which should
 * update a pending YNAB row, and which are new. This file holds the ORDER of the tiers and the
 * one step that must come before all of them; each tier is a function in `match-tiers.ts`.
 * Pure; reaches client bundles (alias in `web/next.config.ts`).
 */
import { EMPTY_DECISION_LOOKUP, type DecisionLookup } from './sync-decisions.js';
import { importIdCandidates } from './import-id.js';
import { providerKey } from './match-criteria.js';
import {
  clearedDateAmountTier,
  importIdTier,
  ledgerTier,
  legacyIdDateOnlyTier,
  matchRow,
  pendingDateAmountTier,
  pendingFuzzyPayeeTier,
  pendingPayeeTier,
  restatementRepairTier,
  scheduleMergedTier,
  transferPlaceholderTier,
  type Claim,
  type MatchRow,
  type MatchState,
  type Pass2State,
  type Tier,
} from './match-tiers.js';
import type { DateWindow } from './sync-windows.js';
import type {
  MatchedBy,
  MatchResult,
  MatchRule,
  ProviderTransaction,
  ResolvedRowDirective,
  YnabTransaction,
} from './types.js';

/** Optional inputs that refine matching without changing its defaults. */
export interface MatchOptions {
  /**
   * The account's provider key (e.g. `'max'`, `'visaCal'`) — the SAME string `toYnabTransactions`
   * receives, so the id this tier looks for is the id the create path wrote. REQUIRED, no default:
   * a default reproduced the dead-tier bug — for months every row silently fell through to
   * the date+amount tiers because this compared against `ys:bank:`.
   */
  provider: string;
  /**
   * Rows already reconciled in an earlier review, from the sync-decisions ledger. Consulted
   * here — inside the one entry point every caller goes through — so no caller can forget it.
   *
   * Needed because a YNAB *pending* row stays uncleared with no `import_id` even after we
   * update it (YNAB forbids setting `import_id` on an existing transaction), so without
   * the ledger the same row is re-offered as a pending update on every sync.
   *
   * Note this covers reconciliations ONLY. A row the user skipped is deliberately not
   * recorded and comes back — see `sync-decisions.ts`.
   */
  decisions?: DecisionLookup;
  /**
   * Provider-rules directives, keyed by the SAME transaction objects passed in
   * `providerTransactions` (object identity, not value). A row whose directive is
   * `kind: 'transfer'` unlocks the transfer-placeholder tier: it may claim a pending
   * YNAB transfer to the same target account even though neither the amount nor the
   * payee matches (a user-created placeholder carries an ESTIMATED amount and an
   * English "Transfer : …" payee, so the exact-amount and payee tiers can never see
   * it). Absent → matching behaves exactly as before.
   */
  directives?: ReadonlyMap<ProviderTransaction, ResolvedRowDirective>;
  /**
   * Skip pass 2: only an exact claim (pass 1) counts, and every other row is new. The
   * reconciliation check uses it, because it must not call a bank row "in YNAB" on a guess
   * (a same-payee pending row at another amount). Absent → both passes run, as before.
   */
  exactOnly?: boolean;
  /** Windows actually fetched in a partial or windows-limited run; fallback keys outside them are not released. */
  fetchedWindows?: readonly DateWindow[];
}

/** A tier and the name of its rule, which the match result keeps for diagnosis. */
type NamedTier<S extends MatchState = MatchState> = readonly [MatchRule, Tier<S>];

/** Pass 1, strongest claim first. Every fetched row goes through it. */
const PASS_1: readonly NamedTier[] = [
  ['importId', importIdTier], // 1: its reserved exact id, else a legacy id at the same amount
  ['ledger', ledgerTier], // 1.5: reconciled with this YNAB row in an earlier review
  ['clearedDateAmount', clearedDateAmountTier], // 2: a cleared row, ±1 day, exact amount
  ['pendingDateAmount', pendingDateAmountTier], // 3: a pending row, ±1 day, exact amount
];

/** Pass 2: only the rows pass 1 left, once every exact claim has its YNAB row. */
const PASS_2: readonly NamedTier<Pass2State>[] = [
  ['restatementRepair', restatementRepairTier], // 3.25: our own import, at an amount the provider re-stated
  ['legacyIdDateOnly', legacyIdDateOnlyTier], // 3.3: a legacy id on date alone
  ['transferPlaceholder', transferPlaceholderTier], // 3.5: a rule's transfer → its pending placeholder, ±3 days
  ['pendingPayee', pendingPayeeTier], // 4: a pending row, same payee, exact amount, ±3 days
  ['pendingFuzzyPayee', pendingFuzzyPayeeTier], // 5: a pending row, same payee, ±400 ILS, ±3 days, never a guess
  ['scheduleMerged', scheduleMergedTier], // 5.5: the row YNAB merged our import into, ±10 days
];

/**
 * Match provider transactions against existing YNAB transactions
 * to find which ones are new (don't exist in YNAB yet)
 */
export function matchTransactions(
  providerTransactions: ProviderTransaction[],
  ynabTransactions: YnabTransaction[],
  options: MatchOptions
): MatchResult {
  const claimed = new Set<string>();
  const byImportId = indexByImportId(ynabTransactions);
  // Before ANY tier: every row's exact import id claims its YNAB row (DECISIONS #70).
  const reservedExact = reserveExactImportIds(
    providerTransactions,
    options.provider,
    byImportId,
    claimed
  );
  const state: MatchState = {
    provider: options.provider,
    ynabTransactions,
    settled: options.decisions ?? EMPTY_DECISION_LOOKUP,
    directives: options.directives,
    byImportId,
    keyCounts: countKeys(providerTransactions),
    reservedExact,
    claimed,
    ...(options.fetchedWindows !== undefined ? { fetchedWindows: options.fetchedWindows } : {}),
  };

  const newTransactions: ProviderTransaction[] = [];
  const matchedTransactions: MatchResult['matchedTransactions'] = [];
  const pendingMatches: MatchResult['pendingMatches'] = [];
  const matchedBy: MatchedBy[] = [];
  const place = (row: MatchRow, { claim, rule }: RuledClaim): void => {
    const into = claim.as === 'pending' ? pendingMatches : matchedTransactions;
    into.push({ provider: row.tx, ynab: claim.ynab });
    matchedBy.push({ ynabId: claim.ynab.id, rule });
    claimed.add(claim.ynab.id);
  };

  const leftAfterPass1: MatchRow[] = [];
  for (const [index, tx] of providerTransactions.entries()) {
    const row = matchRow(tx, index, state.keyCounts);
    const claim = firstClaim(PASS_1, row, state);
    if (claim) place(row, claim);
    else leftAfterPass1.push(row);
  }

  if (options.exactOnly) {
    for (const row of leftAfterPass1) newTransactions.push(row.tx);
  } else {
    const pass2: Pass2State = { ...state, pass2Rows: leftAfterPass1.map((row) => row.tx) };
    for (const row of leftAfterPass1) {
      const claim = firstClaim(PASS_2, row, pass2);
      if (claim) place(row, claim);
      else newTransactions.push(row.tx); // Priority 6: No match → new transaction
    }
  }

  return {
    newTransactions,
    matchedTransactions,
    pendingMatches,
    matchedBy,
    stats: {
      total: providerTransactions.length,
      new: newTransactions.length,
      matched: matchedTransactions.length,
      pending: pendingMatches.length,
    },
  };
}

interface RuledClaim {
  claim: Claim;
  rule: MatchRule;
}

/** The first tier's claim, in order, with its rule; later tiers are not asked. */
function firstClaim<S extends MatchState>(
  tiers: readonly NamedTier<S>[],
  row: MatchRow,
  state: S
): RuledClaim | undefined {
  for (const [rule, tier] of tiers) {
    const claim = tier(row, state);
    if (claim) return { claim, rule };
  }
  return undefined;
}

/** `MatchState.byImportId`: every YNAB row with an import_id, bucketed by it, in input order. */
function indexByImportId(
  ynabTransactions: readonly YnabTransaction[]
): Map<string, YnabTransaction[]> {
  const byImportId = new Map<string, YnabTransaction[]>();
  for (const ynabTx of ynabTransactions) {
    if (ynabTx.import_id === null) continue;
    const bucket = byImportId.get(ynabTx.import_id);
    if (bucket) bucket.push(ynabTx);
    else byImportId.set(ynabTx.import_id, [ynabTx]);
  }
  return byImportId;
}

/** `MatchState.keyCounts`: how many fetched rows share each ledger key. */
function countKeys(providerTransactions: readonly ProviderTransaction[]): Map<string, number> {
  const keyCounts = new Map<string, number>();
  for (const tx of providerTransactions) {
    const k = providerKey(tx);
    keyCounts.set(k, (keyCounts.get(k) ?? 0) + 1);
  }
  return keyCounts;
}

/**
 * Reservation pre-pass: every row's EXACT import id claims its YNAB row before ANY row reaches
 * a weaker tier, and that is load-bearing (DECISIONS #70). An exact id is the strongest claim
 * there is, but the date+amount tiers below it are per-row: if bank row X (new, same amount, a
 * day from Y) came before bank row Y in the fetch, X reached priority 2 first, found the cleared
 * YNAB row that Y imported on an earlier sync, and took it. Y then found its bucket claimed and
 * ended `new`; the import was refused as a `duplicate_import_id` (row marked skipped) and X, a
 * real charge, was never created. The outcome depended on fetch order. Reserving every exact id
 * up front means a weaker tier can only ever take a row no fetched bank row owns by id — the
 * same "weaker claim waits" fix as `findLegacyImportIdMatch` and the restatement tier
 * (`match-tiers.ts`). `importIdTier` still TAKES the match at its row's turn.
 *
 * Indexed by POSITION (parallel to `providerTransactions`), not by row object: the same object
 * passed twice must reserve two separate entries, never overwrite one. Adds each reserved row to
 * `claimed`, the one write to it outside `matchTransactions`' placing of a claim.
 */
function reserveExactImportIds(
  providerTransactions: readonly ProviderTransaction[],
  provider: string,
  byImportId: ReadonlyMap<string, readonly YnabTransaction[]>,
  claimed: Set<string>
): Array<YnabTransaction | undefined> {
  return providerTransactions.map((providerTx) => {
    const exact = importIdCandidates(providerTx, provider).exact;
    const reserved = exact
      ? byImportId.get(exact)?.find((ynabTx) => !claimed.has(ynabTx.id))
      : undefined;
    if (reserved) claimed.add(reserved.id);
    return reserved;
  });
}
