/**
 * What YNAB history says about a payee: its usual category, once overall and once per direction
 * (`buildPayeeCategoryMap`, `findPayeeCategory`, sign-aware), and its usual split shape
 * (`buildSplitShapeMap`, `findSplitShape`). Both learners skip transfer-shaped rows by one rule
 * (`isTransferHistoryRow`). Pure; reaches client bundles (alias in `web/next.config.ts`).
 */
import {
  categoryAllowedForAmount,
  pickDirectionalCategory,
  type CategoryDirection,
} from './category-policy.js';
import { isSplitTransaction } from './splits.js';
import { isTransferPayeeName, normalizePayeeName } from './payee-names.js';
import type {
  YnabTransaction,
  PayeeCategoryMapping,
  PayeeCategoryPick,
  SplitShape,
} from './types.js';

/**
 * Whether a YNAB history row must not be learned from as payee history — it either IS a
 * transfer (`transfer_account_id`, the structural signal `mapYnabTransactions` carries) or it
 * merely carries a transfer-shaped payee LABEL (a fabricated external payee, which has no
 * `transfer_account_id` for the structural check to catch).
 *
 * Shared by BOTH learners fed from the same history array — `buildPayeeCategoryMap` and
 * `buildSplitShapeMap` — so the rule can't drift between them. Callers are expected to have
 * already rejected a row with no `payee_name`.
 */
function isTransferHistoryRow(tx: YnabTransaction): boolean {
  return !!tx.transfer_account_id || isTransferPayeeName(tx.payee_name);
}

/** Category-usage tally for one slice of a payee's history (overall, outflows, or inflows). */
type CategoryTally = Map<string, PayeeCategoryPick>;

function tally(counts: CategoryTally, categoryId: string, categoryName: string): void {
  const entry = counts.get(categoryId);
  if (entry) {
    entry.count++;
    return;
  }
  counts.set(categoryId, { categoryId, categoryName, count: 1 });
}

/** The most-used category in a tally; ties keep the first seen. */
function winner(counts: CategoryTally): PayeeCategoryPick | null {
  let best: PayeeCategoryPick | null = null;
  for (const entry of counts.values()) {
    if (!best || entry.count > best.count) best = entry;
  }
  return best;
}

/**
 * Build a payee→category mapping from YNAB transaction history.
 *
 * Groups transactions by normalized payee name and finds the most common category — **once
 * overall and once per direction** (outflow / inflow). A payee that moves money both ways
 * (`bit`, `העברה`, `ישראכרט`) is categorized differently in each, and reading only the overall
 * winner is what used to suggest the income-only `Inflow: Ready to Assign` on expenses. Zero-
 * amount history counts toward the overall winner only — it belongs to neither direction.
 *
 * A direction bucket never tallies a category the policy forbids for that direction. History
 * contains exactly such rows — the bug being fixed here imported expenses into Ready to Assign —
 * and counting them would let an impossible pairing win its bucket, costing the payee a
 * suggestion it has a perfectly good answer for.
 */
export function buildPayeeCategoryMap(
  ynabTransactions: YnabTransaction[]
): Map<string, PayeeCategoryMapping> {
  const payeeCategoryCounts = new Map<
    string,
    {
      originalName: string;
      categories: CategoryTally;
      outflow: CategoryTally;
      inflow: CategoryTally;
    }
  >();

  for (const tx of ynabTransactions) {
    // Skip transactions without payee or category, and transfer-shaped rows: learning one
    // produces a bogus payee like "Transfer : Investment - Broker" that then gets suggested on
    // unrelated transactions (see `isTransferHistoryRow`).
    if (!tx.payee_name || !tx.category_id || !tx.category_name || isTransferHistoryRow(tx)) {
      continue;
    }

    const normalizedPayee = normalizePayeeName(tx.payee_name);

    if (!payeeCategoryCounts.has(normalizedPayee)) {
      payeeCategoryCounts.set(normalizedPayee, {
        originalName: tx.payee_name,
        categories: new Map(),
        outflow: new Map(),
        inflow: new Map(),
      });
    }

    const payeeData = payeeCategoryCounts.get(normalizedPayee)!;
    tally(payeeData.categories, tx.category_id, tx.category_name);
    if (tx.amount !== 0 && categoryAllowedForAmount(tx.category_name, tx.amount)) {
      const bucket = tx.amount < 0 ? payeeData.outflow : payeeData.inflow;
      tally(bucket, tx.category_id, tx.category_name);
    }
  }

  // Now build the final map with most common category per payee
  const result = new Map<string, PayeeCategoryMapping>();

  for (const [normalizedPayee, payeeData] of payeeCategoryCounts) {
    const mostCommon = winner(payeeData.categories);

    if (mostCommon) {
      result.set(normalizedPayee, {
        payeeName: normalizedPayee,
        originalPayeeName: payeeData.originalName,
        categoryId: mostCommon.categoryId,
        categoryName: mostCommon.categoryName,
        count: mostCommon.count,
        outflow: winner(payeeData.outflow),
        inflow: winner(payeeData.inflow),
      });
    }
  }

  return result;
}

/**
 * Find an existing payee's category from the mapping.
 * Uses exact match on normalized payee name.
 *
 * Pass the transaction's `amount` to get the direction-appropriate category: the returned
 * mapping's `categoryId`/`categoryName`/`count` are then the payee's most common category among
 * its history in that direction, `direction` says which slice that was, and the result is `null`
 * when the only candidate would be income-only on an outflow (see `pickDirectionalCategory`).
 * Omitting `amount` returns the payee's overall winner, as this function always did.
 *
 * Note the returned `outflow`/`inflow` buckets are the ORIGINAL ones, not rewritten to match the
 * pick — read `direction` rather than comparing them to `categoryId`.
 */
export function findPayeeCategory(
  payeeName: string,
  payeeMap: Map<string, PayeeCategoryMapping>,
  amount?: number
): (PayeeCategoryMapping & { direction: CategoryDirection }) | null {
  const normalized = normalizePayeeName(payeeName);
  const mapping = payeeMap.get(normalized);
  if (!mapping) return null;

  const pick = pickDirectionalCategory(mapping, amount);
  if (!pick) return null;

  return { ...mapping, ...pick };
}

/**
 * Build a payee→split-shape mapping from YNAB transaction history — the split analogue of
 * `buildPayeeCategoryMap`, and deliberately fed by the SAME `ynabTransactions` array at the
 * SAME call site: `subtransactions` was already present on every history row and simply being
 * thrown away, so learning shapes from it costs zero extra API calls.
 *
 * A history transaction contributes only if:
 * - it has a `payee_name` (no payee → nothing to key it by), AND
 * - it IS a split (`isSplitTransaction`) with at least 2 sub-lines, AND
 * - after dropping any sub-line with no `category_id` (a template/uncategorized line), at
 *   least 2 CATEGORIZED lines remain — a transaction that drops below 2 is skipped ENTIRELY,
 *   not stored as a degenerate 1-line "split".
 *
 * The stored shape is the MOST RECENT contributing split for that payee — ties on `date` are
 * broken by comparing `id` as a string (the larger string wins), so the result is deterministic
 * regardless of input order. `count` is the number of contributing splits that share the KEPT
 * shape specifically (same set of category ids, order-insensitive) — NOT every split the payee
 * has ever had, which would let an unrelated shape's history inflate confidence in the one
 * actually being suggested. It drives `SplitSuggestion` confidence (`buildSplitSuggestion`
 * in splits.ts: `count >= 3` → `'high'`, i.e. "seen this exact shape at least 3 times"), while
 * the kept shape itself is about recency. These are deliberately different axes: recency picks
 * WHICH shape to suggest, frequency (of THAT shape) says HOW confident to be.
 *
 * Keyed by `normalizePayeeName(payee_name)`, carrying `originalPayeeName` for display —
 * mirroring `buildPayeeCategoryMap` exactly.
 */
export function buildSplitShapeMap(ynabTransactions: YnabTransaction[]): Map<string, SplitShape> {
  const contributionsByPayee = new Map<
    string,
    {
      originalName: string;
      contributions: Array<{ id: string; date: string; total: number; lines: SplitShape['lines'] }>;
    }
  >();

  for (const tx of ynabTransactions) {
    // Cheapest-first: the two structural checks eliminate the vast majority of history rows
    // (only a few dozen of ~1800 are splits) before the regex below runs at all.
    if (!tx.payee_name || !isSplitTransaction(tx)) continue;
    // Same eligibility rule as `buildPayeeCategoryMap`, which feeds from this same array. Of the
    // two clauses in `isTransferHistoryRow`, it is the NAME one that can actually fire on a
    // split here — a transfer carrying subtransactions was not observed in a live 1794-row probe.
    if (isTransferHistoryRow(tx)) continue;

    const subs = tx.subtransactions ?? [];
    if (subs.length < 2) continue;

    const categorizedLines = subs
      .filter((s) => s.category_id !== null)
      .map((s) => ({
        categoryId: s.category_id as string,
        categoryName: s.category_name ?? '',
        amount: s.amount,
        memo: s.memo,
      }));
    if (categorizedLines.length < 2) continue;

    const normalizedPayee = normalizePayeeName(tx.payee_name);
    if (!contributionsByPayee.has(normalizedPayee)) {
      contributionsByPayee.set(normalizedPayee, { originalName: tx.payee_name, contributions: [] });
    }
    contributionsByPayee.get(normalizedPayee)!.contributions.push({
      id: tx.id,
      date: tx.date,
      total: tx.amount,
      lines: categorizedLines,
    });
  }

  // The "shape" a contribution belongs to: its set of category ids, order-insensitive.
  // Sorting means two splits with the same categories entered in a different line order still
  // count as the same shape — matches how a user would describe "the usual split".
  const shapeKey = (c: { lines: SplitShape['lines'] }): string =>
    c.lines
      .map((l) => l.categoryId)
      .sort()
      .join('|');

  const result = new Map<string, SplitShape>();
  for (const [normalizedPayee, { originalName, contributions }] of contributionsByPayee) {
    let mostRecent = contributions[0]!;
    for (const c of contributions.slice(1)) {
      if (c.date > mostRecent.date || (c.date === mostRecent.date && c.id > mostRecent.id)) {
        mostRecent = c;
      }
    }

    const chosenKey = shapeKey(mostRecent);

    result.set(normalizedPayee, {
      payeeName: normalizedPayee,
      originalPayeeName: originalName,
      lines: mostRecent.lines,
      total: mostRecent.total,
      date: mostRecent.date,
      count: contributions.filter((c) => shapeKey(c) === chosenKey).length,
    });
  }

  return result;
}

/**
 * Find a payee's learned split shape from the mapping. Exact match on normalized payee name —
 * mirrors `findPayeeCategory`.
 */
export function findSplitShape(
  payeeName: string,
  shapes: Map<string, SplitShape>
): SplitShape | null {
  const normalized = normalizePayeeName(payeeName);
  return shapes.get(normalized) ?? null;
}
