/**
 * Split-transaction support.
 *
 * YNAB models a split transaction as ONE transaction carrying a `subtransactions[]` array.
 * Its own `category_id` is reported as a pseudo-category ("Split") that is NOT assignable — a
 * split is only ever CREATED by sending `subtransactions[]` with each line's own
 * `category_id` (possibly `null`); there is no "set category_id to Split" API call. This
 * module is the pure math/detection layer that the review UI and the import route build on:
 * validating a set of user-edited lines against a total, apportioning remainders, converting
 * between the API's read/write shapes and the review-row shape, and pre-filling a plausible
 * split from history.
 *
 * PURE and framework-free by design: no `fs`, no `node:` builtins, no `Date.now()`, no mutation
 * of inputs. It reaches client bundles via `matcher.ts` (which client components import), so
 * anything here that touched the filesystem or the clock would break in the browser. It may
 * import ONLY `./types.js` and `./category-policy.js` — not `matcher.ts` — specifically to avoid
 * an import cycle (`matcher.ts` imports FROM here). `category-policy.ts` is safe to depend on: it
 * imports only types from `./types.js` itself, so this is a one-way edge, not a cycle. That
 * constraint is also why every function here works exclusively in milliunits and takes
 * `totalMilliunits` as an explicit parameter rather than converting from currency units itself:
 * the currency<->milliunits conversion (`toMilliunits`/`fromMilliunits`) lives in `matcher.ts`.
 *
 * All math in this module is exact integer milliunits. No epsilon anywhere — YNAB amounts are
 * already integers, so float tolerance would only hide real off-by-one bugs.
 */
import { disallowedSplitLineName } from './category-policy.js';
import type {
  SplitLine,
  SplitShape,
  SplitSuggestion,
  SyncSessionCategory,
  YnabSaveSubTransaction,
  YnabSubTransaction,
} from './types.js';

// ---------------------------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------------------------

/**
 * True when a YNAB transaction IS a split: it carries at least one sub-line. An empty
 * `subtransactions: []` is deliberately NOT a split (some code path may attach an empty array
 * rather than omitting the key) — only length >= 1 counts, matching the `YnabTransaction`
 * field's own doc comment ("presence with length >= 1 IS the split signal").
 */
export function isSplitTransaction(tx: {
  subtransactions?: readonly YnabSubTransaction[] | null;
}): boolean {
  return !!tx.subtransactions && tx.subtransactions.length > 0;
}

/**
 * True when `categoryId` cannot actually be assigned in this budget — the case in practice is
 * YNAB's "Split" pseudo-category id, but the check is deliberately SET-based (not a hardcoded
 * UUID): that id is budget-specific, so detection has to be "not in the assignable snapshot",
 * never a literal string comparison.
 *
 * Returns `false` on an EMPTY `assignableCategoryIds` set: an empty set means we don't KNOW
 * what is assignable (an old session written before this snapshot existed, or a failed
 * category fetch), and treating every category as unassignable in that state would blank out
 * every category on every row. This mirrors `stripUnassignableCategories`'s doctrine in
 * matcher.ts exactly, for the same reason.
 *
 * Also returns `false` for a null/undefined `categoryId` — an ABSENT category isn't
 * "unassignable", it simply hasn't been set yet.
 */
export function isUnassignableCategory(
  categoryId: string | null | undefined,
  assignableCategoryIds: ReadonlySet<string>
): boolean {
  if (assignableCategoryIds.size === 0) return false;
  if (!categoryId) return false;
  return !assignableCategoryIds.has(categoryId);
}

/**
 * True when an EXISTING YNAB transaction's categorization must not be touched by a review-row
 * update: either it already carries sub-lines, or (the fallback for session JSON captured
 * before subtransactions were read) its own `category_id` is unassignable — the same signal
 * `stripUnassignableCategories` uses in ynab-payloads.ts. Session-writer code uses this once,
 * at session-creation time, to set `SyncSessionPendingUpdate.categoryLocked`.
 */
export function isLockedSplit(
  ynab: { category_id?: string | null; subtransactions?: readonly YnabSubTransaction[] | null },
  assignableCategoryIds: ReadonlySet<string>
): boolean {
  return (
    isSplitTransaction(ynab) || isUnassignableCategory(ynab.category_id, assignableCategoryIds)
  );
}

// ---------------------------------------------------------------------------------------------
// Validation & remainder math
// ---------------------------------------------------------------------------------------------

/** One reason a set of split lines isn't ready to import. */
export type SplitProblem =
  | { kind: 'malformed_amount'; lineIds: string[] }
  | { kind: 'no_lines' }
  | { kind: 'too_few_lines'; count: number }
  | { kind: 'unbalanced'; remainder: number }
  | { kind: 'zero_amount'; lineIds: string[] }
  | { kind: 'missing_category'; lineIds: string[] }
  | { kind: 'duplicate_line_id'; lineIds: string[] }
  // Appended LAST in the union, and pushed LAST in `validateSplitLines`, so every existing
  // `toEqual`/positional assertion on `problems` keeps its order.
  | { kind: 'disallowed_category'; lineIds: string[] };

/**
 * The category snapshot `validateSplitLines`/`isCompleteSplit` need to enforce the income-only
 * category policy (`category-policy.ts`) on individual split lines — the same snapshot a
 * session already carries as `SyncSession.categories`. Optional everywhere it's threaded: an
 * omitted (or empty — see below) policy leaves split validation exactly as it was before C3.
 */
export interface SplitPolicy {
  /** Empty (or omitted entirely) means "can't tell what's assignable" and is a no-op — the
   *  same doctrine `isUnassignableCategory`/the rest of `category-policy.ts` already use for an
   *  unknown/failed category snapshot, rather than treating an empty universe as "reject
   *  everything". */
  categories: SyncSessionCategory[];
}

export interface SplitValidation {
  ok: boolean;
  /** `totalMilliunits - sum(lines)` — see `splitRemainder`. Always reported, even when
   *  `problems` short-circuits (e.g. `no_lines`), so a caller never has to recompute it. */
  remainder: number;
  problems: SplitProblem[];
}

/**
 * `totalMilliunits - sum(lines)`. Positive means the lines fall short of the total (more to
 * assign); negative means they overshoot it. Zero means the split balances exactly.
 *
 * Per-line SIGN is deliberately unconstrained here — YNAB allows a refund line inside an
 * outflow split (e.g. a store credit netted against a purchase in the same charge). Only the
 * SUM across all lines is constrained to equal the total; this function is exactly that sum's
 * complement, so it naturally imposes no sign restriction on any individual line.
 */
export function splitRemainder(lines: readonly SplitLine[], totalMilliunits: number): number {
  const sum = lines.reduce((acc, l) => acc + l.amount, 0);
  return totalMilliunits - sum;
}

/**
 * Validate a set of user-edited split lines against the transaction's total. Reports EVERY
 * applicable problem, in this STABLE declared order — `malformed_amount`, `no_lines`,
 * `too_few_lines`, `unbalanced`, `zero_amount`, `missing_category`, `duplicate_line_id` — so the
 * UI can render a deterministic problem list and so `problems` is directly `toEqual`-comparable
 * in tests. `ok` is true iff `problems` is empty.
 *
 * `malformed_amount` is checked FIRST and is not merely a style preference: TypeScript types are
 * erased at runtime, so a hand-rolled request body (the PATCH route this feeds) or a stale
 * session file can hand this function a line whose `amount` isn't actually a `number` at all
 * (e.g. a JSON string). `splitRemainder` sums with `+`, so a string amount can string-concatenate
 * its way to a `remainder` that accidentally reads as `0` — a malformed amount makes the
 * remainder meaningless, so it must be reported (and surfaced to the user) ahead of, not instead
 * of, whatever `unbalanced`/other checks the corrupted sum happens to also trip. A line's amount
 * counts as malformed unless it is a `Number.isSafeInteger` value — amounts are integer
 * milliunits by contract, so this one predicate rejects strings, `null`, `undefined`, `NaN`,
 * `Infinity`, and non-integer floats in one shot.
 *
 * `no_lines` short-circuits: an empty list reports ONLY `no_lines` (checking "is it balanced"
 * against zero lines would otherwise fire `unbalanced` for every nonzero total, which adds
 * nothing an empty split doesn't already say). Every other combination composes: a single
 * unbalanced line reports BOTH `too_few_lines` AND `unbalanced`, because unlike the empty case,
 * a lone line is still meaningfully "one line short of balanced OR not".
 *
 * `policy` (optional) additionally enforces the income-only category policy
 * (`category-policy.ts`) PER LINE via `disallowedSplitLineName` (see its doc for the "line sign
 * OR parent sign" rule), appending `disallowed_category` LAST (after `duplicate_line_id`) when it
 * fires, so this stays additive to every existing declared-order guarantee above. Omitting
 * `policy`, or passing one with an empty `categories` snapshot, leaves this check a no-op —
 * matching `category-policy.ts`'s own "unknown snapshot is not evidence of a violation" doctrine.
 */
export function validateSplitLines(
  lines: readonly SplitLine[],
  totalMilliunits: number,
  policy?: SplitPolicy
): SplitValidation {
  const remainder = splitRemainder(lines, totalMilliunits);

  if (lines.length === 0) {
    return { ok: false, remainder, problems: [{ kind: 'no_lines' }] };
  }

  const problems: SplitProblem[] = [];

  const malformedAmountIds = lines
    .filter((l) => !Number.isSafeInteger(l.amount))
    .map((l) => l.lineId);
  if (malformedAmountIds.length > 0) {
    problems.push({ kind: 'malformed_amount', lineIds: malformedAmountIds });
  }

  if (lines.length < 2) {
    problems.push({ kind: 'too_few_lines', count: lines.length });
  }

  if (remainder !== 0) {
    problems.push({ kind: 'unbalanced', remainder });
  }

  const zeroAmountIds = lines.filter((l) => l.amount === 0).map((l) => l.lineId);
  if (zeroAmountIds.length > 0) {
    problems.push({ kind: 'zero_amount', lineIds: zeroAmountIds });
  }

  const missingCategoryIds = lines.filter((l) => l.categoryId === null).map((l) => l.lineId);
  if (missingCategoryIds.length > 0) {
    problems.push({ kind: 'missing_category', lineIds: missingCategoryIds });
  }

  const seen = new Set<string>();
  const duplicateIds = new Set<string>();
  for (const l of lines) {
    if (seen.has(l.lineId)) duplicateIds.add(l.lineId);
    seen.add(l.lineId);
  }
  if (duplicateIds.size > 0) {
    problems.push({ kind: 'duplicate_line_id', lineIds: [...duplicateIds] });
  }

  if (policy?.categories.length) {
    const disallowedIds = lines
      .filter((l) => disallowedSplitLineName(l, totalMilliunits, policy.categories) !== null)
      .map((l) => l.lineId);
    if (disallowedIds.length > 0) {
      problems.push({ kind: 'disallowed_category', lineIds: disallowedIds });
    }
  }

  return { ok: problems.length === 0, remainder, problems };
}

/** Convenience wrapper over `validateSplitLines(...).ok`, for call sites that only need the
 *  boolean (e.g. gating an "Apply" button). `policy` threads straight through — see
 *  `validateSplitLines`'s doc comment. */
export function isCompleteSplit(
  lines: readonly SplitLine[],
  totalMilliunits: number,
  policy?: SplitPolicy
): boolean {
  return validateSplitLines(lines, totalMilliunits, policy).ok;
}

// ---------------------------------------------------------------------------------------------
// Editing helpers
// ---------------------------------------------------------------------------------------------

/**
 * The next line id, as `max(existing "sl-N" numbers) + 1` — deliberately NOT `count + 1`, so
 * removing a middle line (e.g. deleting "sl-2" out of sl-1/sl-2/sl-3) can never hand out an id
 * that collides with a line still in the array. Ids that don't match the `sl-<N>` shape are
 * ignored safely (treated as contributing no number), rather than throwing.
 */
export function nextLineId(lines: readonly SplitLine[]): string {
  let max = 0;
  for (const l of lines) {
    const m = /^sl-(\d+)$/.exec(l.lineId);
    if (!m) continue;
    const n = Number(m[1]);
    if (n > max) max = n;
  }
  return `sl-${max + 1}`;
}

/** A fresh, uncategorized split line ready to be appended to the editor's line list. */
export function newSplitLine(lines: readonly SplitLine[], amount = 0): SplitLine {
  return { lineId: nextLineId(lines), amount, categoryId: null, categoryName: null, memo: null };
}

/**
 * Put the ENTIRE current remainder onto one line — the "Apply remainder" one-click action.
 * Adding `splitRemainder(lines, total)` to the target line's amount makes the new sum equal
 * `total` exactly, by construction.
 *
 * Returns the SAME array reference (no-op) when the remainder is already zero or `lineId`
 * doesn't match any line — the same no-op convention already used by `upsertAlias`/
 * `pruneDecisions` elsewhere in this codebase, so callers can cheaply detect "nothing changed"
 * via `===`. Never mutates the input array or its line objects; the returned array is built
 * with a fresh object only for the changed line.
 */
export function applyRemainderTo(
  lines: readonly SplitLine[],
  lineId: string,
  totalMilliunits: number
): SplitLine[] {
  const remainder = splitRemainder(lines, totalMilliunits);
  if (remainder === 0) return lines as SplitLine[];
  if (!lines.some((l) => l.lineId === lineId)) return lines as SplitLine[];

  return lines.map((l) => (l.lineId === lineId ? { ...l, amount: l.amount + remainder } : l));
}

// ---------------------------------------------------------------------------------------------
// Conversion
// ---------------------------------------------------------------------------------------------

/**
 * Convert review-row `SplitLine`s to YNAB's write shape. A TOTAL function — it never throws,
 * even on unbalanced/invalid lines; validating BEFORE calling this is the caller's job
 * (`validateSplitLines`). Drops `lineId` (never sent to YNAB — it exists only for this
 * module/the UI), emits `category_id` explicitly — including an explicit `null` for an
 * uncategorized line, since omitting the key entirely vs. sending `null` are different
 * instructions to the API — and OMITS the `memo` key entirely when the line's memo is blank, so
 * YNAB doesn't store an empty string. Never emits a payee: a split line is not itself an
 * external payee/transfer target.
 */
export function toSaveSubtransactions(lines: readonly SplitLine[]): YnabSaveSubTransaction[] {
  return lines.map((l) => ({
    amount: l.amount,
    category_id: l.categoryId,
    ...(l.memo ? { memo: l.memo } : {}),
  }));
}

// ---------------------------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------------------------

/** Convert a learned `SplitShape` into editable `SplitLine`s, with positional ids. */
export function shapeToLines(shape: SplitShape): SplitLine[] {
  return shape.lines.map((l, i) => ({
    lineId: `sl-${i + 1}`,
    amount: l.amount,
    categoryId: l.categoryId,
    categoryName: l.categoryName,
    memo: l.memo,
  }));
}

/**
 * Build a pre-fill suggestion from a learned split shape for a transaction whose total is
 * `totalMilliunits`.
 *
 * Carries the template's amounts VERBATIM — deliberately NOT scaled to `totalMilliunits`. The
 * real case this exists for is a recurring bill whose total moved because ONE component
 * changed (e.g. ₪191.33 → ₪187.36 because the phone line got cheaper this month): scaling the
 * whole split proportionally would invent wrong amounts for the components that didn't
 * actually change. Pre-filling the known shape and showing the user a remainder to clear in
 * one click (via `applyRemainderTo`) matches how YNAB's own split editor behaves, and never
 * invents a number nobody actually charged.
 *
 * Confidence reflects how many times this shape has been observed: `count >= 3` → `'high'`,
 * `count === 2` → `'medium'`, otherwise (`count === 1` or an unexpected `0`) → `'low'`.
 */
export function buildSplitSuggestion(shape: SplitShape, totalMilliunits: number): SplitSuggestion {
  const lines = shapeToLines(shape);
  const remainder = splitRemainder(lines, totalMilliunits);
  const confidence = shape.count >= 3 ? 'high' : shape.count === 2 ? 'medium' : 'low';
  const reason =
    remainder === 0
      ? `${shape.originalPayeeName} is usually split this way (seen ${shape.count}x)`
      : `${shape.originalPayeeName} is usually split this way (seen ${shape.count}x); ` +
        `adjust ${remainder} milliunits to match this transaction's total`;

  return { lines, source: 'payee_split_history', confidence, reason, templateTotal: shape.total };
}

// ---------------------------------------------------------------------------------------------
// Mode-exclusivity constants
// ---------------------------------------------------------------------------------------------

/**
 * A review row is EXACTLY one of: a transfer, a split, or a single-category row. These three
 * "clear the other modes" patches live here — not in a component — so that single invariant has
 * one home instead of being re-derived (and potentially drifting) at every call site that
 * switches a row's mode.
 */
export const CLEAR_SPLIT = { splitLines: null } as const;
export const CLEAR_TRANSFER = {
  transferPayeeId: null,
  transferAccountId: null,
  transferAccountName: null,
} as const;
export const CLEAR_CATEGORY = { categoryId: null, categoryName: null } as const;

/**
 * Whether an EXISTING non-split YNAB transaction can be converted into a split via `PUT` +
 * `subtransactions`.
 *
 * **Measured against the live API** — probe run `ms0oo3wr`, 2026-07-25
 * (a one-off probe, since removed from the tree; decision 0025):
 * ```
 * SPLIT_CONVERSION=supported detail=subtransactions.length=2
 * SPLIT_CATEGORY_CHANGE_BLOCKED=true
 * SPLIT_SURVIVES_PAYEE_MEMO_UPDATE=true
 * CREATE_WITH_SPLIT_PSEUDO_CATEGORY=silently-uncategorized
 * COMPOSITE_ID_RESOLVABLE=true  COMPOSITE_ID_HAS_SUBS=false
 * SPLIT_CONVERSION_COMPOSITE_ID=not-attempted
 * ```
 *
 * **Proven**: a PLAIN existing transaction (a plain-UUID id) CAN be converted into a split via
 * `PUT` with `category_id: null` + `subtransactions[]` — this disproves the widespread claim
 * that it can't. An already-split transaction's `category_id` still cannot be changed
 * afterwards, and its sub-categories survive an unrelated payee/memo update untouched.
 *
 * **NOT proven**: the app's real pending rows carry *scheduled-occurrence* composite ids of the
 * form `{uuid}_{date}` (e.g. `{uuid}_2026-07-18`), not plain UUIDs. Conversion was deliberately
 * NOT attempted on one in the probe — doing so would have converted a real user transaction —
 * so whether a composite id silently ignores `subtransactions` (a 200 that changes nothing) is
 * still an open question. That silent no-op is exactly the failure mode this ticket
 * exists to eliminate, which is why it must never be trusted on a PUT response alone: the
 * import route (its pending stage, `web/src/lib/import/update-rows.ts`) re-reads every
 * split-conversion transaction via `getTransactionById` after the update and requires non-empty
 * `subtransactions` before counting it as success — a per-row error otherwise, naming the
 * scheduled-occurrence possibility, never a silently-accepted no-op.
 *
 * While this is `false`, splits are NEW-ROWS-ONLY: a pending update must not attempt to turn an
 * existing transaction into a split. Flip back to `false` (this branch is deliberately kept,
 * not deleted, in both the PATCH route and the import route) if the composite-id case turns out
 * to misbehave in a way the read-back verification doesn't fully cover.
 */
export const PENDING_SPLIT_CONVERSION_SUPPORTED = true;
