/**
 * Propagate a just-picked or just-approved category to the other rows for the same expense.
 *
 * The problem: reviewing several months at once, a merchant YNAB has no history for shows
 * up many times, and EVERY one of those rows lands with `categoryId: null`. Auto-categorization
 * (`buildPayeeCategoryMap` → `resolvePayeeAndCategory`) can't help — by definition there is no
 * history yet. So the user categorizes the same payee over and over.
 *
 * The fix: when a person picks a category on a row, or approves a row WITH a category, pre-fill
 * that category onto the other rows for the same expense that are still uncategorized or still
 * hold an earlier fill from here — exactly the way a history suggestion pre-fills today. A fill
 * follows the person's latest choice; a category they set on a row themselves is never touched.
 * The rows stay `pending`: this suggests, it does not decide.
 *
 * The same module holds the rule for the review's bulk "Set category"
 * (`bulkCategoryFor`): which selected rows can take one category at once.
 *
 * Scope is the CURRENT review only (nothing is persisted to config). Once these rows import,
 * the category is in YNAB and the existing payee-history + learned-alias machinery picks it up
 * on the next sync on its own — a persisted store would only duplicate that.
 *
 * Pure and dependency-free (no fs, no React, no Date.now) so Jest runs it and the Zustand
 * store can import it from a client bundle — same rule as `review-merge.ts`. Needs a
 * `.js → .ts` alias in `web/next.config.ts`.
 */

import {
  categoryAllowedForAmount,
  findCategoryFullNameById,
  isUnassignableInternalCategory,
} from './category-policy.js';
import { assignableCategoryIds, isTransferRow, normalizePayeeName } from './matcher.js';
import type {
  CategorySuggestion,
  SyncSession,
  SyncSessionCandidate,
  SyncSessionCategory,
  SyncSessionPendingUpdate,
} from './types.js';

/** A review row of either kind — both carry the fields propagation reads. */
export type PropagationRow = SyncSessionCandidate | SyncSessionPendingUpdate;

/** The slice of a session propagation needs. Structurally satisfied by `SyncSession`. */
export type PropagationSession = Pick<
  SyncSession,
  'id' | 'categories' | 'newTransactions' | 'pendingUpdates'
>;

/** The approved row whose category is being spread, flattened to what matching needs. */
export interface PropagationSource {
  sessionId: string;
  rowId: string;
  /** Raw bank description — stable across payee renames. */
  description: string;
  payeeName: string;
  /** `'rule'` = a provider rule rewrote a GENERIC description (see the guard below).
   *  Explicitly `| undefined` — copied straight off the row under `exactOptionalPropertyTypes`. */
  payeeSource?: 'rule' | undefined;
  categoryId: string;
  categoryName: string;
}

/** One row to fill, with the category resolved against ITS OWN session's snapshot. */
export interface PropagationTarget {
  sessionId: string;
  rowId: string;
  categoryId: string;
  categoryName: string;
}

/** The `CategorySuggestion.source` stamped on propagated rows (chip: "Same payee"). */
export const PROPAGATION_SOURCE = 'session_learned' as const;

/**
 * Flatten an approved row into a propagation source, or null when there is nothing to
 * propagate: a transfer (transfers carry no category) or a row without a resolved
 * category. `categoryName` is required too — it is the fallback key for re-resolving the
 * category in a session that doesn't know the id.
 *
 * An unassignable internal category (`Uncategorized`, `Deferred Income SubCategory`) is
 * refused outright — YNAB accepts it on no transaction at all, so spreading it would only
 * manufacture rows the import route has to reject.
 *
 * **The name is resolved from the id against `categories` first**, the row's own `categoryName`
 * being only a fallback for an id the snapshot doesn't know — the same order, and for the same
 * reason, as `disallowedCategoryName`. `categoryId` is what reaches YNAB; `categoryName` is a
 * display label nothing cross-validates against it (the AI response and the row PATCH route
 * each write the two independently). Trusting the label would let a row carrying
 * `{id: <Ready to Assign>, name: "🍎 Groceries"}` — which every id-first check upstream lets
 * through on an INFLOW row, where RTA is legal — spread that id onto the merchant's expense
 * rows. Resolving here fixes it once for the policy check below, for
 * `resolveCategoryForSession`'s by-name fallback, and for the label `propagationUpdate` writes.
 */
export function buildPropagationSource(
  sessionId: string,
  row: PropagationRow,
  categories: SyncSessionCategory[]
): PropagationSource | null {
  if (isTransferRow(row)) return null;
  if (row.categoryId === null || row.categoryName === null) return null;

  const categoryName = findCategoryFullNameById(row.categoryId, categories) ?? row.categoryName;
  if (isUnassignableInternalCategory(categoryName)) return null;

  return {
    sessionId,
    rowId: row.rowId,
    description: row.provider.description,
    payeeName: row.payeeName,
    payeeSource: row.payeeSource,
    categoryId: row.categoryId,
    categoryName,
  };
}

/** Equal after normalization, and not the empty string (blank never matches blank). */
function sameNonEmpty(a: string, b: string): boolean {
  const na = normalizePayeeName(a);
  return na.length > 0 && na === normalizePayeeName(b);
}

/**
 * Does `row` still carry the category an earlier propagation filled in, untouched since?
 *
 * `propagationUpdate` writes the category and a `session_learned` suggestion naming the SAME
 * category. A person who then picks another category on the row changes `categoryId` but not
 * the suggestion, so the two disagree (the cell's chip reads "Manual") and the row is theirs.
 */
export function holdsPropagatedFill(row: PropagationRow): boolean {
  const suggestion = row.categorySuggestion;
  return (
    row.categoryId !== null &&
    suggestion !== null &&
    suggestion.source === PROPAGATION_SOURCE &&
    suggestion.categoryId === row.categoryId
  );
}

/**
 * Is `row` (in session `sessionId`) another instance of the source's expense, still waiting
 * for a category — or still holding an earlier fill that should follow the source's?
 *
 * Eligibility: not the source row itself, still `pending`, not a transfer, and either
 * uncategorized or holding an untouched propagated fill (`holdsPropagatedFill`). So a person who
 * corrects their pick sees the earlier fills follow, while a category they chose on a row
 * themselves is never overwritten. A fill that already holds the category is matched here but
 * is no work: `isFillTarget` drops it, against the id resolved for its own session.
 *
 * Match: same normalized payee name OR same normalized bank description. The payee arm
 * catches rows the user has already renamed; the description arm catches the ones they
 * haven't, so renaming the row you approve doesn't strand the rest.
 *
 * Rule guard: the description arm is skipped when EITHER side has `payeeSource: 'rule'`. A
 * provider rule rewrites a generic description (every Hapoalim `לטובת:` transfer shares one)
 * into a specific payee, so matching those by description would fuse unrelated transactions.
 * Same reasoning as the `payeeSource !== 'rule'` filter on alias capture.
 *
 * Category policy: matching is sign-blind (a refund and the purchase it reverses share a payee),
 * so the source's category has to be legal for THIS row's amount. Only income-only categories
 * are sign-restricted — an ordinary category is fine in both directions, which is exactly why a
 * refund belongs on the same expense category. Without this, categorizing a refund as
 * `Inflow: Ready to Assign` would spread it onto that merchant's expense rows, and
 * `sanitizeSessionCategories` would silently strip the fill back off on the next read.
 *
 * Checked against `source.categoryName`, which `buildPropagationSource` has already resolved
 * FROM the id — so this is `disallowedCategoryName`'s id-first rule, just with the lookup hoisted
 * out. It has to be hoisted: this predicate is re-run by the store against live state before
 * every write and has no snapshot of its own to resolve against.
 */
export function isSiblingRow(
  source: PropagationSource,
  row: PropagationRow,
  sessionId: string
): boolean {
  // rowIds are session-local (`new-1` exists in every session) — compare the pair.
  if (sessionId === source.sessionId && row.rowId === source.rowId) return false;
  if (row.reviewStatus !== 'pending') return false;
  if (row.categoryId !== null && !holdsPropagatedFill(row)) return false;
  if (isTransferRow(row)) return false;
  if (!categoryAllowedForAmount(source.categoryName, row.provider.amount)) return false;

  if (sameNonEmpty(row.payeeName, source.payeeName)) return true;
  if (source.payeeSource === 'rule' || row.payeeSource === 'rule') return false;
  return sameNonEmpty(row.provider.description, source.description);
}

/**
 * Should `row` be written with `categoryId` (the source's category as resolved for the row's own
 * session)? A sibling (`isSiblingRow`) that does not already hold it. The one predicate behind
 * `buildPropagationTargets` and the store's live re-check before each write, so the two cannot
 * disagree.
 */
export function isFillTarget(
  source: PropagationSource,
  row: PropagationRow,
  sessionId: string,
  categoryId: string
): boolean {
  return row.categoryId !== categoryId && isSiblingRow(source, row, sessionId);
}

/**
 * Resolve the source category against one session's snapshot.
 *
 * Sessions in a review share a YNAB budget, so the id is normally valid everywhere; this is
 * the safety net for when it isn't. An EMPTY snapshot is trusted rather than treated as
 * "knows nothing" — same no-op reasoning as `stripUnassignableCategories`.
 */
function resolveCategoryForSession(
  source: Pick<PropagationSource, 'categoryId' | 'categoryName'>,
  categories: SyncSessionCategory[]
): { categoryId: string; categoryName: string } | null {
  const ids = assignableCategoryIds(categories);
  if (ids.size === 0 || ids.has(source.categoryId)) {
    return { categoryId: source.categoryId, categoryName: source.categoryName };
  }

  const byName = categories
    .flatMap((g) => g.categories)
    .find((c) => c.fullName === source.categoryName);
  return byName ? { categoryId: byName.id, categoryName: byName.fullName } : null;
}

/**
 * The review's bulk "Set category": the category one selected row takes, resolved against its
 * own session's snapshot, or null when the row cannot take it and is skipped.
 *
 * A row takes it only while it is `pending` and plainly categorizable: never a transfer, a split
 * (a decided one, or a YNAB split this row only updates, `categoryLocked`), or a row whose create
 * may already have reached YNAB (`createOutcomeUnknown`, whose fields the row PATCH refuses). The
 * category must be one this row may carry: its name is resolved from the id first (the picker's
 * label is not the authority, as in `buildPropagationSource`), and an income-only category never
 * lands on an outflow. Rows that already carry a category are overwritten — the person chose
 * these rows and this category.
 */
export function bulkCategoryFor(
  row: PropagationRow,
  category: { categoryId: string; categoryName: string },
  categories: SyncSessionCategory[]
): { categoryId: string; categoryName: string } | null {
  if (row.reviewStatus !== 'pending') return null;
  if (isTransferRow(row)) return null;
  if (row.splitLines?.length) return null;
  if ('categoryLocked' in row && row.categoryLocked) return null;
  if ('createOutcomeUnknown' in row && row.createOutcomeUnknown) return null;

  const categoryName =
    findCategoryFullNameById(category.categoryId, categories) ?? category.categoryName;
  const resolved = resolveCategoryForSession(
    { categoryId: category.categoryId, categoryName },
    categories
  );
  if (!resolved) return null;
  if (!categoryAllowedForAmount(resolved.categoryName, row.provider.amount)) return null;
  return resolved;
}

/**
 * Every row across the loaded sessions that should be filled from `source`, in session then
 * row order. A session that can accept neither the category id nor its name contributes
 * nothing — better to leave those rows uncategorized than to write an id they don't know.
 */
export function buildPropagationTargets(
  source: PropagationSource,
  sessions: PropagationSession[]
): PropagationTarget[] {
  const targets: PropagationTarget[] = [];

  for (const session of sessions) {
    const resolved = resolveCategoryForSession(source, session.categories);
    if (!resolved) continue;

    for (const row of [...session.newTransactions, ...session.pendingUpdates]) {
      if (isFillTarget(source, row, session.id, resolved.categoryId)) {
        targets.push({ sessionId: session.id, rowId: row.rowId, ...resolved });
      }
    }
  }

  return targets;
}

/**
 * The row patch for one target: the category plus a `session_learned` suggestion so the
 * category cell explains itself ("Same payee" chip + this reason as its tooltip).
 *
 * `confidence: 'medium'` — deliberately NOT 'high'. The signal is strong (the user just chose
 * this exact category for this exact payee), but it is still a fuzzy name/description match
 * rather than YNAB-backed history, so the row STAYS in the "needs review" tab (whose predicate
 * is `categoryId === null || confidence !== 'high'`) and gets looked at before it is approved.
 *
 * Be precise about what that does and does not gate: `approve-auto-categorized` skips these
 * rows twice over (it wants `confidence === 'high'` AND `source === 'payee_history'`), but the
 * "Approve All" button (`approve-categorized`) approves every pending row that
 * `rowIsApprovable` — propagated rows included. Keeping them in triage is what makes that safe.
 */
export function propagationUpdate(
  source: PropagationSource,
  target: PropagationTarget
): { categoryId: string; categoryName: string; categorySuggestion: CategorySuggestion } {
  return {
    categoryId: target.categoryId,
    categoryName: target.categoryName,
    categorySuggestion: {
      categoryId: target.categoryId,
      categoryName: target.categoryName,
      source: PROPAGATION_SOURCE,
      confidence: 'medium',
      reason: `Same payee as "${source.payeeName}", categorized earlier in this review`,
    },
  };
}
