/**
 * Whether a review row may be approved, and the transforms every row patch goes through so it
 * stays honest: `rowIsApprovable`, `isAutoApprovable`, `expectedTotalMilliunits` (a split's
 * target), `healStaleTransferPayee`, `withApprovalDemotion`, and their one composition,
 * `composeRowUpdate`. Pure; reaches client bundles (alias in `web/next.config.ts`).
 */
import { isTrustedSuggestion, type AgentOwnershipInput } from './agent-proposal.js';
import { disallowedCategoryName } from './category-policy.js';
import { isCompleteSplit } from './splits.js';
import { toMilliunits } from './milliunits.js';
import { isTransferPayeeName } from './payee-names.js';
import type {
  SyncSessionCandidate,
  SyncSessionCategory,
  SyncSessionPendingUpdate,
  SplitLine,
  CategorySuggestion,
  RowUpdate,
} from './types.js';

/** True when a review row is an inter-account transfer (has a resolved transfer payee). */
export function isTransferRow(row: { transferPayeeId?: string | null }): boolean {
  return !!row.transferPayeeId;
}

/**
 * Heals a stale YNAB transfer-payee LABEL left behind when a review row exits transfer mode
 * without its `payeeName` being cleaned up.
 *
 * The shape being healed: the payee picker's transfer branch
 * (`web/src/components/pickers/payee-autocomplete.tsx:135`) overwrites a row's `payeeName`
 * with the denormalized `"Transfer : <Account Name>"` label when a user marks it as a
 * transfer, while `CLEAR_TRANSFER` (`splits.ts`) nulls only the three transfer-target fields
 * and never touches `payeeName`. A row left with a transfer LABEL and no transfer target
 * fabricates a bogus external YNAB payee on import (see `isTransferPayeeName` above) and gets
 * captured as a learned payee alias, silently renaming every future occurrence of that bank
 * description to "Transfer : X" forever.
 *
 * ⚠️ It is NOT reachable by "mark a transfer, then pick a category" — an earlier version of
 * this comment claimed that, and it is wrong. `CategoryCell` hard-returns the locked transfer
 * pill while `isTransfer` (`web/src/components/review/category-cell.tsx:112`), so neither the
 * category picker nor the split-editor button renders on a transfer row and neither
 * `CLEAR_TRANSFER` call site there can fire on one. What IS live: a direct PATCH to
 * `/api/sessions/[id]/transaction/[rowId]` that clears the transfer fields without replacing
 * the payee, and the retroactive case below — healing a row already left stale (by an older
 * build, or such a PATCH) the next time an ordinary edit clears its transfer fields.
 *
 * Heals to `row.provider.description` — the honest "no rename happened" default — rather than
 * `ynabTransaction.payee_name`: a rule-driven transfer PLACEHOLDER (see the
 * transfer-placeholder tier in docs/reference/sync-logic.md) can itself carry an English `"Transfer : <account>"` YNAB
 * payee, so that field is not a safe healing source. `provider.description` also has the
 * useful property that `captureAliases` skips a pair whose normalized payee equals
 * its normalized description — so a healed row can never itself become a bad learned alias.
 *
 * ⚠️ For a PENDING row, the import route sends `payee_name: provider.description` to YNAB
 * (`buildUpdates` in `web/src/lib/import/update-rows.ts` substitutes `t.payeeName` in for
 * `provider.description`, and `toYnabUpdateTransactions` sends it) — so healing renames the
 * EXISTING YNAB transaction to
 * the raw bank description. That's an accepted trade-off, not an oversight: it's exactly why
 * `ynabTransaction.payee_name` was rejected as the healing source two paragraphs up.
 *
 * Fires when ALL of:
 * 1. `updates.transferPayeeId === null` — the patch is LEAVING transfer mode. Deliberately a
 *    strict `=== null` check, not falsy: `RowUpdate` is a `Partial`, so an absent key (any
 *    unrelated memo/status patch) is also falsy and must NOT trigger a heal.
 * 2. `isTransferPayeeName(row.payeeName)` — the row currently carries a transfer label.
 * 3. `updates.payeeName === undefined` — the patch does not set its own payee. The payee
 *    picker's own handlers always set an explicit `payeeName`; that choice must always win
 *    over the heal.
 * 4. `row.provider.description.trim() !== ''` — never write a blank payee. A blank
 *    description is left alone so the import-route's existing guard rejects the row visibly,
 *    rather than silently writing garbage.
 *
 * Deliberately does NOT require `isTransferRow(row)` (i.e. does not consult the row's CURRENT
 * `transferPayeeId` — only the incoming patch and the label matter). `handlePickCategory`
 * spreads `CLEAR_TRANSFER` UNCONDITIONALLY ("even if neither was actually set — a harmless
 * no-op patch then", per its own comment), so a row that was ALREADY left stale by some
 * earlier patch gets healed retroactively the next time the user touches its category. That
 * retroactive property is free and valuable, so it must not be tightened away later.
 *
 * Never mutates `row` or `updates`. Returns `updates` unchanged when the conditions above
 * aren't all met.
 */
export function healStaleTransferPayee(
  row: { payeeName: string; provider: { description: string } },
  updates: RowUpdate
): RowUpdate {
  if (
    updates.transferPayeeId === null &&
    isTransferPayeeName(row.payeeName) &&
    updates.payeeName === undefined &&
    row.provider.description.trim() !== ''
  ) {
    return { ...updates, payeeName: row.provider.description };
  }
  return updates;
}

/**
 * The single source of truth for a split's TARGET total, in milliunits — shared by
 * `rowIsApprovable`, the import builders (`toYnabTransactions`/`toYnabUpdateTransactions`), and
 * (later) the split editor.
 *
 * For a PENDING row (one that already has an `ynabTransaction`) this is the EXISTING YNAB
 * amount, deliberately NOT the bank amount: a split-conversion update carries no `amount` field
 * (unlike every other pending update — YNAB ignores amount changes on a split), and YNAB rejects a set of subtransactions that
 * doesn't sum to the parent's CURRENT amount. Real-data regression: a bank row of -187.36
 * (-187360 milliunits) matched an existing YNAB row already at -191330 milliunits — validating
 * against the bank amount would build a request YNAB refuses outright.
 *
 * For a NEW row (no `ynabTransaction`) it is `toMilliunits(provider.amount)` — there is no
 * existing YNAB amount to defer to.
 */
export function expectedTotalMilliunits(row: {
  provider?: { amount: number };
  ynabTransaction?: { amount: number };
}): number {
  if (row.ynabTransaction) {
    return row.ynabTransaction.amount;
  }
  return toMilliunits(row.provider?.amount ?? 0);
}

/**
 * True when a review row is ready to approve/import. Checked in this exact PRECEDENCE order:
 *
 * 1. Transfers carry no category by design.
 * 2. `categoryLocked` — an EXISTING YNAB split (or unassignable-category row): the category
 *    snapshot is resolved ONCE at session-creation time (see `isLockedSplit` in splits.ts /
 *    `SyncSessionPendingUpdate.categoryLocked`'s doc comment), so this stays a plain flag check
 *    here, not a recomputation. This is LOAD-BEARING: `buildPayeeCategoryMap` used to learn
 *    YNAB's non-assignable "Split" pseudo-category from history and pre-fill it as a real
 *    `categoryId`, which is exactly how 8 rows imported with an unusable category id. Removing
 *    that bogus pre-fill (so a real split's own row never gets a fake single category again)
 *    would otherwise leave every such row with `categoryId: null` and NO way to satisfy the
 *    plain `categoryId` check below — i.e. it would recreate the "review that can't be
 *    finished" bug this same change is fixing. `categoryLocked` is what keeps those rows
 *    approvable (for their payee/memo update) without a category.
 * 3. A user-authored split (`splitLines`) is approvable iff it's COMPLETE — balanced against
 *    `expectedTotalMilliunits(row)` with no other problems, INCLUDING the income-only category
 *    policy per line when `opts.categories` is given (see `isCompleteSplit`/C3). An empty
 *    `splitLines: []` array falls through to the plain category check below (it does not count
 *    as "has a split").
 * 4. Otherwise, a category id is required — and, when `opts.categories` is given, it must also
 *    pass the income-only policy (`disallowedCategoryName`), same as branch 3. This is what makes
 *    `rowIsApprovable` itself the ONE place every caller (bulk "Approve All", the Approve button's
 *    disabled state, `import-readiness.ts`, `withApprovalDemotion`) gets the plain-category policy
 *    check for free — before this, only the split branch consulted it, and `withApprovalDemotion`
 *    had to re-check `disallowedCategoryName` itself as a bolted-on second condition.
 *
 * `opts.categories` (optional) is the session's category snapshot, threaded straight into
 * `isCompleteSplit`/`disallowedCategoryName` — omitted, or given an EMPTY array, this behaves
 * exactly as before (branches 3 and 4 both treat "no categories to check against" as "can't tell,
 * so don't flag" — same convention as `isUnassignableCategory`'s doc comment).
 */
export function rowIsApprovable(
  row: {
    categoryId?: string | null;
    categoryName?: string | null;
    transferPayeeId?: string | null;
    categoryLocked?: boolean;
    splitLines?: SplitLine[] | null;
    provider?: { amount: number };
    ynabTransaction?: { amount: number };
  },
  opts?: { categories?: SyncSessionCategory[] | undefined }
): boolean {
  if (isTransferRow(row)) return true;
  if (row.categoryLocked) return true;
  if (row.splitLines?.length) {
    return isCompleteSplit(
      row.splitLines,
      expectedTotalMilliunits(row),
      opts?.categories ? { categories: opts.categories } : undefined
    );
  }
  if ((row.categoryId ?? null) === null) return false;
  if (!opts?.categories?.length) return true;
  return disallowedCategoryName(row, row.provider?.amount ?? 0, opts.categories) === null;
}

/**
 * A patch can make an APPROVED row un-importable — "Remove split" (`CLEAR_SPLIT`) clears its
 * only categorization, a category is cleared, a transfer target is dropped. Before this, the row
 * kept saying `approved`: the footer counted it, the dialog summed it, and the import route
 * silently dropped it and reported success ("Import 3" landed 2, green result). If the MERGED row
 * (the row as it would read after this patch lands) would be approved-but-unapprovable, the
 * returned patch also demotes it to `pending` — so the footer/dialog/import route all see an
 * honest status instead of having to re-derive readiness themselves.
 *
 * Pure and shared: `web/src/lib/session-store.ts`'s `updateTransaction` (via `composeRowUpdate`)
 * is the AUTHORITATIVE call (every API caller, including a direct `curl`, reaches it); the
 * client store mirrors it up front (also via `composeRowUpdate`) so the optimistic row and the
 * wire body can't diverge — same shape as `healStaleTransferPayee`.
 *
 * `updates`' `undefined`-valued keys mean "leave as is" (the same convention `applyRowUpdate`
 * already uses) and are never merged into `merged` — only used to compute the row's prospective
 * state, never written back onto `row`/`updates` themselves (both are read-only here).
 *
 * `rowIsApprovable(merged, opts)` alone is now sufficient: its plain-`categoryId` branch consults
 * `opts.categories` itself (folded in — see its own doc comment), so this function no longer needs
 * a separate `disallowedCategoryName` re-check of its own. It used to (belt-and-suspenders with
 * the import route's own `rejectDisallowed`/`sanitizeSessionCategories`), back when
 * `rowIsApprovable`'s plain-category branch was policy-blind.
 */
export function withApprovalDemotion<R extends SyncSessionCandidate | SyncSessionPendingUpdate>(
  row: R,
  updates: RowUpdate,
  opts?: { categories?: SyncSessionCategory[] | undefined }
): RowUpdate {
  const merged: R = { ...row };
  for (const [key, value] of Object.entries(updates)) {
    if (value !== undefined) (merged as unknown as Record<string, unknown>)[key] = value;
  }
  if (merged.reviewStatus !== 'approved') return updates;

  const stillApprovable = rowIsApprovable(merged, opts);

  if (!stillApprovable) {
    return { ...updates, reviewStatus: 'pending' };
  }
  return updates;
}

/**
 * The ONE composition of every row-patch transform, in a defined order, so the server's
 * authoritative chokepoint (`updateTransaction` in web/src/lib/session-store.ts) and the client
 * store's optimistic mirror (web/src/stores/session-store.ts) can never disagree on what a patch
 * means: first `healStaleTransferPayee` (a patch leaving transfer mode gets its stale
 * "Transfer : X" payee replaced), then `withApprovalDemotion` (a patch that would leave an
 * APPROVED row un-importable also demotes it). Heal first so the demotion sees the payee the row
 * will actually carry; a transform that reads the other's output belongs here, not at a call site.
 */
export function composeRowUpdate<R extends SyncSessionCandidate | SyncSessionPendingUpdate>(
  row: R,
  updates: RowUpdate,
  opts?: { categories?: SyncSessionCategory[] | undefined }
): RowUpdate {
  return withApprovalDemotion(row, healStaleTransferPayee(row, updates), opts);
}

/**
 * True when a row qualifies for BULK "approve auto-categorized" — the lifted form of a
 * predicate that used to be hand-rolled in three places (`web/src/stores/session-store.ts`'s
 * `bulkApproveAutoCategorized`/`approveHighConfidenceReview`, and the
 * `approve-auto-categorized` branch of `web/src/app/api/sessions/[id]/transaction/bulk/route.ts`)
 * — literally the predicate that let the 8 Split-pseudo-category rows get bulk-approved on
 * 2026-07-24, because it never consulted `rowIsApprovable` at all.
 *
 * Requires `rowIsApprovable(row)` FIRST, so a transfer/locked-split/complete-split row can never
 * be waved through by this path (none of those carry a plain high-confidence `categoryId`
 * suggestion in the first place, but the explicit gate makes that a guarantee, not an accident).
 * Then requires a TRUSTED suggestion (`isTrustedSuggestion`, agent-proposal.ts: a category, a
 * `'high'`-confidence suggestion, and no payee, category or memo an AI agent proposed, DECISIONS
 * #131) from `'payee_history'`, i.e. "we've seen this exact payee before and always categorized
 * it the same way," which is the one signal safe enough to skip a human look entirely. A review
 * found an agent's payee and memo riding a high history category through here; the rule now
 * refuses any row an agent touched until a person changes what it wrote.
 *
 * `opts` (optional) forwards straight to `rowIsApprovable` — see its doc comment.
 */
export function isAutoApprovable(
  row: AgentOwnershipInput & {
    transferPayeeId?: string | null;
    categoryLocked?: boolean;
    splitLines?: SplitLine[] | null;
    provider?: { amount: number };
    ynabTransaction?: { amount: number };
    categorySuggestion?: Pick<CategorySuggestion, 'confidence' | 'source'> | null;
  },
  opts?: { categories?: SyncSessionCategory[] | undefined }
): boolean {
  return (
    rowIsApprovable(row, opts) &&
    isTrustedSuggestion(row) &&
    row.categorySuggestion?.source === 'payee_history'
  );
}
