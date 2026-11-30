/**
 * The request bodies sent to YNAB: creates (`toYnabTransactions`, `toYnabTransferTransactions`),
 * updates of a matched pending row (`toYnabUpdateTransactions`, `toYnabTransferUpdates`), the one
 * bank-truth rule they share (`writesBankTruth`), the memo rule (`nonBlank`), and the strip of
 * unassignable category ids from updates. Pure; reaches client bundles (alias in
 * `web/next.config.ts`).
 */
import {
  isSplitTransaction,
  validateSplitLines,
  toSaveSubtransactions,
  PENDING_SPLIT_CONVERSION_SUPPORTED,
  type SplitProblem,
} from './splits.js';
import { toMilliunits } from './milliunits.js';
import { generateImportId } from './import-id.js';
import { transactionsMatch } from './match-criteria.js';
import type {
  ProviderTransaction,
  YnabTransaction,
  YnabCreateTransaction,
  YnabUpdateTransaction,
  SyncSessionCategory,
  SplitLine,
} from './types.js';

/**
 * Render a `SplitValidation`'s problems as a short human-readable string for an error message.
 * Not exported — an internal detail of the two `toYnab*` throw messages below.
 */
function describeSplitProblems(problems: readonly SplitProblem[]): string {
  return problems
    .map((p) => {
      switch (p.kind) {
        case 'unbalanced':
          return `unbalanced (remainder ${p.remainder} milliunits)`;
        case 'too_few_lines':
          return `too_few_lines (${p.count})`;
        case 'no_lines':
          return 'no_lines';
        case 'disallowed_category':
          return `income-only category on line(s) ${p.lineIds.join(', ')}`;
        case 'malformed_amount':
        case 'zero_amount':
        case 'missing_category':
        case 'duplicate_line_id':
          return `${p.kind} (${p.lineIds.join(', ')})`;
      }
    })
    .join('; ');
}

/**
 * Transaction with assigned category for YNAB creation.
 *
 * `categoryId` is nullable (widened for splits): a split row (`splitLines`) carries no single
 * category — its categorization lives entirely in `subtransactions` — so `null` here means
 * "the split lines are the category," not "missing." `toYnabTransactions` still throws when
 * NEITHER `categoryId` nor `splitLines` is present, exactly as it always has for a bare missing
 * category.
 */
export interface CategorizedTransaction {
  transaction: ProviderTransaction;
  categoryId: string | null;
  /** Presence (length >= 1) makes this a SPLIT create: emits `category_id: null` +
   *  `subtransactions` instead of `categoryId`. Validated against `toMilliunits(tx.amount)` —
   *  a NEW row has no existing YNAB amount to defer to (contrast the pending-update path, which
   *  validates against `ynab.amount` — see `expectedTotalMilliunits`). */
  splitLines?: SplitLine[];
}

/**
 * Options for `toYnabTransactions`.
 */
export interface ToYnabCreateOptions {
  /** The session's category snapshot — passed straight to `validateSplitLines` so a split whose
   *  lines balance but assign an income-only category to an outflow throws just like an
   *  unbalanced split does. Omitted (or an empty snapshot) leaves split validation unchanged. */
  categories?: SyncSessionCategory[];
}

/**
 * Convert categorized provider transactions to YNAB create format.
 *
 * Per transaction, in order:
 * 1. `splitLines?.length` → validate against `toMilliunits(tx.amount)` (and, if `opts.categories`
 *    is given, the income-only category policy per line); throws (naming the description,
 *    date, and the specific problems) if unbalanced/incomplete/disallowed. On success emits
 *    `category_id: null` + `subtransactions` instead of a plain `category_id`.
 * 2. else `categoryId` → today's plain-category body, byte-identical to before this change.
 * 3. else → throws, as today.
 */
export function toYnabTransactions(
  categorizedTransactions: CategorizedTransaction[],
  ynabAccountId: string,
  provider: string,
  opts?: ToYnabCreateOptions
): YnabCreateTransaction[] {
  return categorizedTransactions.map(({ transaction: tx, categoryId, splitLines }) => {
    const result: YnabCreateTransaction = {
      account_id: ynabAccountId,
      date: tx.date,
      amount: toMilliunits(tx.amount),
      payee_name: tx.description,
      // Bank-fetched rows are already posted → import them cleared (ready to reconcile),
      // unapproved (they land in YNAB's Approve queue). Reconciling stays a manual step.
      cleared: 'cleared',
      approved: false,
    };

    if (splitLines?.length) {
      const validation = validateSplitLines(
        splitLines,
        toMilliunits(tx.amount),
        opts?.categories ? { categories: opts.categories } : undefined
      );
      if (!validation.ok) {
        throw new Error(
          `Invalid split for ${tx.description} on ${tx.date}: ${describeSplitProblems(validation.problems)}`
        );
      }
      result.category_id = null;
      result.subtransactions = toSaveSubtransactions(splitLines);
    } else if (categoryId) {
      result.category_id = categoryId;
    } else {
      throw new Error(`Transaction missing category_id: ${tx.description} on ${tx.date}`);
    }

    const importId = generateImportId(tx, provider);
    if (importId) {
      result.import_id = importId;
    }
    if (tx.memo) {
      result.memo = tx.memo;
    }
    return result;
  });
}

/**
 * Pending match with assigned category for YNAB update.
 *
 * `categoryId` is nullable (widened for splits) for the same reason as
 * `CategorizedTransaction.categoryId`: a split (or a `categoryLocked` row) carries no single
 * category of its own.
 */
export interface CategorizedPendingMatch {
  provider: ProviderTransaction;
  ynab: YnabTransaction;
  categoryId: string | null;
  /** True when the EXISTING YNAB transaction is itself a split (or carries an unassignable
   *  category) — see `SyncSessionPendingUpdate.categoryLocked` / `isLockedSplit` (splits.ts).
   *  Checked FIRST, ahead of `splitLines`/`categoryId`: an update for such a row must never
   *  send `category_id` or `subtransactions`, only payee/memo/approved. */
  categoryLocked?: boolean | undefined;
  /** Presence (length >= 1) makes this a SPLIT-CONVERSION update — gated by
   *  `options.allowSplitConversion`. Validated against `ynab.amount` (the EXISTING YNAB total),
   *  not the bank amount — see `expectedTotalMilliunits`. */
  splitLines?: SplitLine[];
  /** The memo the row should END UP with (the user's edit in review). `null` = no memo, which
   *  clears one YNAB has; absent = leave the YNAB memo alone. Written only when it differs from
   *  `ynab.memo` — see `memoChange`. `provider.memo` is never consulted. */
  memo?: string | null;
}

/** Options for `toYnabUpdateTransactions`. */
export interface ToYnabUpdateOptions {
  /** Whether converting an existing pending transaction into a split via the update API is
   *  allowed. Defaults to `PENDING_SPLIT_CONVERSION_SUPPORTED` — but taken as a PARAMETER
   *  (rather than read directly from the module constant inside the function) so both the
   *  allowed and disallowed branches are unit-testable without mocking a module. */
  allowSplitConversion?: boolean;
  /** The session's category snapshot — see `ToYnabCreateOptions.categories`. Passed
   *  straight to `validateSplitLines` for a split-conversion update; a plain-`categoryId` or
   *  `categoryLocked` update never consults it. */
  categories?: SyncSessionCategory[];
}

/**
 * Convert categorized pending matches to YNAB update format. Per match, in this exact
 * PRECEDENCE order:
 *
 * 1. `categoryLocked` → `{ id, payee_name, approved: false }` only — no bank truth. No `category_id`,
 *    no `subtransactions`, even if `splitLines`/`categoryId` also happen to be set on the row —
 *    the existing transaction's categorization must not be touched.
 * 2. `splitLines?.length` (and `categoryLocked` is NOT set): if `allowSplitConversion` is
 *    false, THROWS — the UI must not have offered the split editor for a pending row while
 *    conversion is unsupported, so silently discarding the user's split work would be worse
 *    than a loud failure. If true, validate the lines against `ynab.amount` (see
 *    `expectedTotalMilliunits`) and emit `category_id: null` + `subtransactions` — and NO bank
 *    truth, since moving the amount would unbalance the lines.
 * 3. else `categoryId` → `category_id` + bank truth.
 * 4. else → throws.
 *
 * Every body carries `memo` only when `match.memo` differs from the YNAB memo (`memoChange`),
 * and bank truth (`bankTruth`) is itself skipped when the YNAB row is already a split.
 */
export function toYnabUpdateTransactions(
  matches: CategorizedPendingMatch[],
  options: ToYnabUpdateOptions = {}
): YnabUpdateTransaction[] {
  const allowSplitConversion = options.allowSplitConversion ?? PENDING_SPLIT_CONVERSION_SUPPORTED;

  const bodies = matches.map((match): YnabUpdateTransaction => {
    const { provider, ynab, categoryId, categoryLocked, splitLines } = match;
    const base = {
      id: ynab.id,
      payee_name: provider.description,
      approved: false,
      ...memoChange(match.memo, ynab.memo),
    };

    // No bank truth on a locked row — see `writesBankTruth`.
    if (categoryLocked) return base;

    if (splitLines?.length) {
      if (!allowSplitConversion) {
        throw new Error(
          `Cannot convert pending transaction to a split (unsupported): ${provider.description} on ${provider.date}`
        );
      }
      const validation = validateSplitLines(
        splitLines,
        ynab.amount,
        options.categories ? { categories: options.categories } : undefined
      );
      if (!validation.ok) {
        throw new Error(
          `Invalid split for ${provider.description} on ${provider.date}: ${describeSplitProblems(validation.problems)}`
        );
      }
      return { ...base, category_id: null, subtransactions: toSaveSubtransactions(splitLines) };
    }

    if (!categoryId) {
      throw new Error(
        `Pending match missing category_id: ${provider.description} on ${provider.date}`
      );
    }

    return { ...base, category_id: categoryId, ...bankTruth(provider, ynab) };
  });
  return bodies.map((update, i) => withClearedWhenBankTruth(update, matches[i]!));
}

/**
 * Mark a pending-row update `cleared` (the bank has posted it, as for a create) — but only when
 * the row as it will read after the update still satisfies the cleared tier's own match
 * (`transactionsMatch`: exact amount, ±1 day). Otherwise a cleared row leaves the pending tiers
 * without qualifying for the cleared one, and a lost ledger entry would make it a duplicate.
 */
function withClearedWhenBankTruth(
  update: YnabUpdateTransaction,
  { provider, ynab }: { provider: ProviderTransaction; ynab: YnabTransaction }
): YnabUpdateTransaction {
  // Only ever lift `uncleared`: the import-id re-offer path also sends already-cleared rows, and
  // writing `cleared` onto a RECONCILED one would silently un-reconcile the account.
  if (ynab.cleared !== 'uncleared') return update;
  const after = { ...ynab, date: update.date ?? ynab.date, amount: update.amount ?? ynab.amount };
  return transactionsMatch(provider, after) ? { ...update, cleared: 'cleared' } : update;
}

/**
 * Whether a pending-row update writes the bank's date and amount onto this YNAB row — the ONE
 * rule, shared by both update builders and the review preview (`pendingCorrection`). The matcher
 * decided the YNAB row IS this bank transaction, so a PENDING row should read what the bank
 * posted (a scheduled occurrence's estimated date, a fuzzy-matched amount). Never when:
 * - the row is not `uncleared`: the import-id re-offer path sends cleared/RECONCILED rows, and
 *   its legacy date-only tier exists to respect an amount the user EDITED in YNAB;
 * - it is a split, or `categoryLocked` (a split or an unassignable category — a
 *   scheduled-occurrence split can arrive WITHOUT its lines, so the split check alone misses
 *   it), or a split conversion: YNAB IGNORES date/amount changes on a split (measured, see YNAB
 *   API Gotchas), and a conversion's lines are balanced against the CURRENT amount. Writing them
 *   anyway would be a silent no-op the cleared check would then trust.
 */
export function writesBankTruth(
  ynab: YnabTransaction,
  { categoryLocked = false, splitConversion = false } = {}
): boolean {
  return (
    ynab.cleared === 'uncleared' && !isSplitTransaction(ynab) && !categoryLocked && !splitConversion
  );
}

function bankTruth(
  provider: ProviderTransaction,
  ynab: YnabTransaction,
  opts: { categoryLocked?: boolean } = {}
): Pick<YnabUpdateTransaction, 'date' | 'amount'> {
  if (!writesBankTruth(ynab, opts)) return {};
  return { date: provider.date, amount: toMilliunits(provider.amount) };
}

/**
 * The `memo` key for an update: present only when the row's final memo differs from what YNAB
 * already has (trimmed; empty = none). An explicit `null` clears a YNAB memo the user removed in
 * review. `undefined` (the caller stated no memo) leaves the YNAB memo alone.
 */
function memoChange(
  finalMemo: string | null | undefined,
  ynabMemo: string | null | undefined
): Pick<YnabUpdateTransaction, 'memo'> {
  if (finalMemo === undefined) return {};
  const next = nonBlank(finalMemo);
  return next === nonBlank(ynabMemo) ? {} : { memo: next };
}

/** A trimmed memo, or `null` when it is missing or only whitespace. */
export function nonBlank(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed;
}

/**
 * Drop `category_id`s that the budget cannot actually accept, given the session's snapshot
 * of real categories.
 *
 * The case in practice is YNAB's **"Split" pseudo-category**: a transaction split across
 * categories reports an internal `category_id` that is not assignable (a split is only
 * created by sending `subtransactions[]`), and `buildPayeeCategoryMap` happily learns it
 * from history. Sending it back is ignored at best, and on an already-split transaction it
 * would otherwise be an attempt to overwrite the user's own sub-categories.
 *
 * Applied to UPDATES only — see the call site in the import route for why creates are left
 * alone.
 *
 * **Status**: this function's remaining job is LEGACY sessions already written to disk
 * before this change — rows captured back when `buildPayeeCategoryMap` could still hand out
 * the unassignable "Split" id as a plain `categoryId`. Freshly-created split rows never reach
 * here with a bogus `category_id` in the first place (`toYnabUpdateTransactions` now emits
 * `category_id: null` + `subtransactions` for those), and this function happens to leave that
 * shape alone too — but only as a side effect of the `!tx.category_id` guard treating `null` as
 * "nothing to strip" (see the pinned regression test in matcher.test.ts), not because it
 * understands splits.
 *
 * No-ops when `assignableCategoryIds` is empty: an empty snapshot means we don't know what
 * is assignable (older sessions, a failed category fetch), and stripping everything there
 * would quietly import uncategorized. Mutates nothing — returns new objects. Pure.
 */
export function stripUnassignableCategories(
  updates: YnabUpdateTransaction[],
  assignableCategoryIds: Set<string>
): YnabUpdateTransaction[] {
  if (assignableCategoryIds.size === 0) return updates;
  return updates.map((tx) => {
    if (!tx.category_id || assignableCategoryIds.has(tx.category_id)) return tx;
    const stripped: YnabUpdateTransaction = { ...tx };
    delete stripped.category_id;
    return stripped;
  });
}

/** Every assignable category id in a session's snapshot (flattened across groups). Pure. */
export function assignableCategoryIds(groups: SyncSessionCategory[]): Set<string> {
  return new Set(groups.flatMap((g) => g.categories.map((c) => c.id)));
}

/** A review row resolved as an inter-account transfer to a target account. */
export interface TransferTransaction {
  transaction: ProviderTransaction;
  /** The target account's transfer_payee_id. */
  transferPayeeId: string;
}

/**
 * Convert transfer rows to YNAB create format: payee_id = the target account's
 * transfer_payee_id and NO category_id (YNAB marks transfers "Category not needed" and
 * auto-creates the mirrored transaction on the other account). Mirrors the importer scripts.
 */
export function toYnabTransferTransactions(
  transfers: TransferTransaction[],
  ynabAccountId: string,
  provider: string
): YnabCreateTransaction[] {
  return transfers.map(({ transaction: tx, transferPayeeId }) => {
    const result: YnabCreateTransaction = {
      account_id: ynabAccountId,
      date: tx.date,
      amount: toMilliunits(tx.amount),
      payee_id: transferPayeeId,
      // Bank-fetched transfer → posted, so import cleared (matches the importer scripts).
      cleared: 'cleared',
      approved: false,
    };
    const importId = generateImportId(tx, provider);
    if (importId) {
      result.import_id = importId;
    }
    if (tx.memo) {
      result.memo = tx.memo;
    }
    return result;
  });
}

/** A pending YNAB transaction to convert into a transfer by setting its payee_id. */
export interface TransferPendingMatch {
  ynab: YnabTransaction;
  /** The bank-fetched row — its date/amount are the truth the update writes onto the
   *  YNAB row. Matters most for transfer PLACEHOLDERS (matched by the rule-driven tier
   *  with NO amount check): the placeholder carries an estimate, and importing the match
   *  is what corrects it. */
  provider: ProviderTransaction;
  /** The target account's transfer_payee_id. */
  transferPayeeId: string;
  /** The row's final memo; `null` clears the YNAB memo, absent leaves it. See `memoChange`. */
  memo?: string | null;
  /** See `SyncSessionPendingUpdate.categoryLocked` — no bank truth on such a row. */
  categoryLocked?: boolean | undefined;
}

/**
 * Convert pending matches to YNAB update format as transfers: set payee_id (no category,
 * no payee_name) plus the bank-truth date/amount. NB: converting an existing transaction
 * into a transfer via the update API should make YNAB create the mirror — and an amount
 * update on an existing transfer should sync its mirror side — verify on a canary before
 * relying on either in bulk.
 */
export function toYnabTransferUpdates(matches: TransferPendingMatch[]): YnabUpdateTransaction[] {
  const bodies = matches.map(
    ({ ynab, provider, transferPayeeId, memo, categoryLocked }): YnabUpdateTransaction => ({
      id: ynab.id,
      payee_id: transferPayeeId,
      approved: false,
      ...memoChange(memo, ynab.memo),
      // Bank-truth correction under the same rule as a plain update (`writesBankTruth`). A
      // rule-matched placeholder is never a split (a top-level transfer can't be one); the
      // split/locked guard covers the hand-marked-in-review path.
      ...bankTruth(provider, ynab, { categoryLocked: categoryLocked === true }),
    })
  );
  return bodies.map((update, i) => withClearedWhenBankTruth(update, matches[i]!));
}
