/**
 * Which YNAB categories may be used for which transactions.
 *
 * YNAB's "Internal Master Category" group is not a normal budget group:
 *
 * - **`Inflow: Ready to Assign`** is real and assignable, but only for INCOME. Assigning it to an
 *   outflow adds the (negative) amount to Ready to Assign — it silently corrupts the budget.
 *   The app used to do exactly that: `buildPayeeCategoryMap` counted a payee's historical
 *   categories sign-blind, so a payee with money moving BOTH ways (`bit`, `העברה`, `ישראכרט`)
 *   resolved to whatever dominated overall — Ready to Assign, from the inflow side — and that
 *   leaked onto its outflow rows as a high-confidence pre-fill.
 * - **`Uncategorized`** and **`Deferred Income SubCategory`** are bookkeeping placeholders YNAB
 *   never accepts as an assignment at all, yet they were offered in the review UI's picker.
 *
 * Everything here is pure and free of `node:` builtins — the review UI's pickers import it, so it
 * reaches client bundles (it has a `.js → .ts` alias in `web/next.config.ts`, like every shared
 * `src/sync/*` module the web app touches).
 *
 * Note the deliberate asymmetry: an ORDINARY category is fine in both directions. A refund lands
 * on the same expense category as the purchase it reverses, so only income-only categories are
 * sign-restricted.
 */

import type {
  PayeeCategoryMapping,
  SyncSession,
  SyncSessionCandidate,
  SyncSessionCategory,
  SyncSessionPendingUpdate,
} from './types.js';

/** YNAB's internal group — stable across budgets, unlike the category ids inside it. */
export const INTERNAL_CATEGORY_GROUP = 'Internal Master Category';

/** `"Internal Master Category"` in the same normal form the name comparisons use. */
const INTERNAL_GROUP_KEY = normalize(INTERNAL_CATEGORY_GROUP);

function normalize(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Split a category name into its group (when present) and its leaf.
 *
 * Names reach us two ways: bare (`"Inflow: Ready to Assign"` — YNAB's `category_name` on a
 * transaction, and what the suggestion path stores) and as a `"Group / Name"` fullName (the picker
 * writes `cat.fullName` onto the row). Real category names contain `/` themselves
 * (`"🧥🧣🎒 Apparel / Footwear / Luggage / Extras"`), so only the FIRST segment is treated as a
 * group, and only when it is the internal group — otherwise the whole string is the leaf.
 */
function parseCategoryName(categoryName: string): { group: string | null; leaf: string } {
  const slash = categoryName.indexOf('/');
  if (slash === -1) return { group: null, leaf: normalize(categoryName) };
  const group = normalize(categoryName.slice(0, slash));
  if (group !== INTERNAL_GROUP_KEY) return { group: null, leaf: normalize(categoryName) };
  return { group, leaf: normalize(categoryName.slice(slash + 1)) };
}

/**
 * YNAB's internal category leaf names.
 *
 * These are qualified enough (`inflow:` prefix) that a user category can't collide with them by
 * accident — deliberately NOT matching a bare `"Ready to Assign"` or `"To be Budgeted"`, which a
 * user could plausibly name a real budget category and which would then be greyed out on every
 * expense with a hint they can't act on. YNAB's own internal names are English-only and not
 * renameable in the app, so there is no locale risk in matching on them.
 */
const INFLOW_ONLY_NAMES = new Set(['inflow: ready to assign', 'inflow: to be budgeted']);

/** Internal placeholders YNAB never accepts as an assignment. */
const UNASSIGNABLE_INTERNAL_NAMES = new Set(['uncategorized', 'deferred income subcategory']);

/**
 * True when this is one of YNAB's internal categories, by leaf name — and, when the string
 * carries a group, only if that group is the internal one (so a user's own `"Uncategorized"`
 * under a real group is left alone).
 */
function isInternal(categoryName: string, names: Set<string>): boolean {
  const { group, leaf } = parseCategoryName(categoryName);
  if (group !== null && group !== INTERNAL_GROUP_KEY) return false;
  return names.has(leaf);
}

/** True for YNAB's Ready-to-Assign category — valid on income, never on an expense. */
export function isInflowOnlyCategory(categoryName: string): boolean {
  return isInternal(categoryName, INFLOW_ONLY_NAMES);
}

/** True for an internal category that cannot be assigned to any transaction. */
export function isUnassignableInternalCategory(categoryName: string): boolean {
  return isInternal(categoryName, UNASSIGNABLE_INTERNAL_NAMES);
}

/**
 * May `categoryName` be used for a transaction of this amount? Amounts follow the provider
 * convention: negative = outflow. Zero is not an outflow, so it is left permissive.
 */
export function categoryAllowedForAmount(categoryName: string, amount: number): boolean {
  if (isUnassignableInternalCategory(categoryName)) return false;
  return !(isInflowOnlyCategory(categoryName) && amount < 0);
}

/**
 * The categories a user may actually pick, for the picker: unassignable
 * internals removed, groups left empty by that removal dropped. Ready to Assign survives here —
 * it is legitimate on inflow rows, and gating it is the caller's job (see
 * {@link categoryAllowedForAmount}), so the picker can still SHOW it disabled on an outflow.
 */
export function selectableCategories(groups: SyncSessionCategory[]): SyncSessionCategory[] {
  return groups
    .map((group) => ({
      ...group,
      // fullName carries the group, so a user's own "Uncategorized" under a real group survives.
      categories: group.categories.filter((cat) => !isUnassignableInternalCategory(cat.fullName)),
    }))
    .filter((group) => group.categories.length > 0);
}

/**
 * A category's group-qualified name from a session's snapshot, or null if the id isn't in it.
 *
 * `fullName`, not the bare leaf, because that is what the policy predicates can classify without
 * ambiguity (a user category legitimately named "Uncategorized" under a real group must not read
 * as YNAB's internal one).
 */
export function findCategoryFullNameById(
  categoryId: string | null | undefined,
  groups: SyncSessionCategory[]
): string | null {
  if (!categoryId) return null;
  for (const group of groups) {
    for (const cat of group.categories) {
      if (cat.id === categoryId) return cat.fullName;
    }
  }
  return null;
}

/**
 * The offending category name when this assignment breaks the policy, else `null`.
 *
 * **The id is resolved against the snapshot FIRST**, and the row's own `categoryName` is only a
 * fallback for an id the snapshot doesn't know. That order matters: `categoryId` is what actually
 * reaches YNAB (`toYnabTransactions` sends `category_id`), while `categoryName` is a display label
 * nothing cross-validates against it — the row PATCH route writes the two fields independently
 * (and the removed AI-suggestion path did too, which is how the mismatch first shipped). Trusting the name would let `{id: <Ready to Assign>, name: "🍎 Groceries"}`
 * walk past every layer of this policy and post an expense to Ready to Assign, and would let
 * `{id: <Groceries>, name: "Inflow: Ready to Assign"}` make the sanitizer destroy a perfectly good
 * category. A name that resolves nowhere at all is permitted, because an unknown snapshot is not
 * evidence of a violation (same reasoning as `stripUnassignableCategories`' empty-snapshot no-op).
 *
 * Shared by the sanitizer below and the import route's last-line-of-defence, so both agree on
 * both halves of the rule.
 */
export function disallowedCategoryName(
  row: { categoryId?: string | null; categoryName?: string | null },
  amount: number,
  groups: SyncSessionCategory[]
): string | null {
  if (!row.categoryId) return null;
  const name = findCategoryFullNameById(row.categoryId, groups) ?? row.categoryName;
  if (!name || categoryAllowedForAmount(name, amount)) return null;
  return name;
}

/**
 * Like `disallowedCategoryName`, but for one line of a split: a line is disallowed when its
 * category fails the policy for EITHER its own signed `amount` OR the split's overall
 * `parentAmount` — an income-only category (Ready to Assign) on a positive line inside an
 * otherwise-outflow split is still wrong, because the split as a whole is still an expense;
 * checking only the line's own sign would let it through. Shared by `validateSplitLines`
 * (`splits.ts`) and the split-line half of `sanitizeSessionCategories` below, so both apply the
 * identical "line sign OR parent sign" rule.
 */
export function disallowedSplitLineName(
  line: { categoryId?: string | null; categoryName?: string | null; amount: number },
  parentAmount: number,
  groups: SyncSessionCategory[]
): string | null {
  return (
    disallowedCategoryName(line, line.amount, groups) ??
    disallowedCategoryName(line, parentAmount, groups)
  );
}

/**
 * The user-facing message for a disallowed (income-only-on-an-outflow) category — the ONE wording
 * both the row PATCH route (plain category) and the import route (`splitLines: true`, since a
 * split line can be the offender there) show. Keeping the two variants together here, rather than
 * hand-written at each call site, is what keeps them from drifting apart.
 */
export function incomeOnlyMessage(categoryName: string, opts?: { splitLines?: boolean }): string {
  const subject = opts?.splitLines
    ? 'a negative transaction (or a split line of one)'
    : 'a negative transaction';
  return `"${categoryName}" is income-only — ${subject} cannot use it. Pick another category.`;
}

/** The direction a suggestion's history came from. `'any'` = the payee's overall winner. */
export type CategoryDirection = 'outflow' | 'inflow' | 'any';

export interface DirectionalCategory {
  categoryId: string;
  categoryName: string;
  count: number;
  direction: CategoryDirection;
}

/**
 * Pick the category to suggest for a payee, given the sign of the transaction at hand.
 *
 * Same-direction history first (a payee's outflows tell you how ITS outflows are categorized),
 * then the overall winner, and `null` rather than anything disallowed. Omitting `amount` means
 * "no direction information" and reproduces the original overall-winner behavior exactly.
 *
 * The disallowed-candidate check is belt-and-braces: `buildPayeeCategoryMap` already refuses to
 * tally an impossible pairing into a direction bucket, so in practice only the overall winner
 * (which is direction-blind by definition) is ever rejected here.
 */
export function pickDirectionalCategory(
  mapping: PayeeCategoryMapping,
  amount?: number
): DirectionalCategory | null {
  const overall: DirectionalCategory = {
    categoryId: mapping.categoryId,
    categoryName: mapping.categoryName,
    count: mapping.count,
    direction: 'any',
  };

  if (amount === undefined) {
    return isUnassignableInternalCategory(overall.categoryName) ? null : overall;
  }

  const direction = amount < 0 ? 'outflow' : 'inflow';
  const bucket = mapping[direction];
  const candidates: DirectionalCategory[] = bucket
    ? [{ ...bucket, direction }, overall]
    : [overall];

  return candidates.find((c) => categoryAllowedForAmount(c.categoryName, amount)) ?? null;
}

/**
 * Strip categories that this policy forbids from a session's rows, in place, and report how many
 * rows changed.
 *
 * Sessions written before the sign-aware fix carry Ready to Assign pre-filled on outflow rows;
 * they self-heal on load rather than needing a re-sync. Already-imported rows are left alone —
 * their category is a record of what went to YNAB, not a pending decision.
 *
 * Clearing the category of an **approved** row also demotes it back to `pending`. Without that,
 * the row keeps a status that says "ready to import" while `rowIsApprovable` now says otherwise,
 * and the import route drops it before its own guard can report anything — the user would see
 * "created 0" with no error and the session would still close as done. Demoting makes the row
 * visibly un-ready in review, which is what the missing category actually means.
 *
 * **`splitLines`**: the same policy is enforced PER LINE of a user-authored split via
 * `disallowedSplitLineName` (see its doc for the "line sign OR parent sign" rule) — shared with
 * `validateSplitLines`'s identical policy check in splits.ts. `row.provider.amount` is currency
 * units here (not the milliunits splits.ts passes), but only the SIGN of the amount matters to
 * the check, and sign survives either unit. Clearing at least one line demotes an **approved**
 * row the same way the plain-category path does, for the identical reason: `rowIsApprovable`
 * would otherwise disagree with a still-"ready" status.
 */
export function sanitizeSessionCategories(session: SyncSession): number {
  let changed = 0;
  const rows: Array<SyncSessionCandidate | SyncSessionPendingUpdate> = [
    ...session.newTransactions,
    ...session.pendingUpdates,
  ];

  for (const row of rows) {
    if (row.reviewStatus === 'imported') continue;
    const amount = row.provider.amount;
    let touched = false;

    if (disallowedCategoryName(row, amount, session.categories)) {
      row.categoryId = null;
      row.categoryName = null;
      if (row.reviewStatus === 'approved') row.reviewStatus = 'pending';
      touched = true;
    }

    const suggestion = row.categorySuggestion;
    if (suggestion && !categoryAllowedForAmount(suggestion.categoryName, amount)) {
      row.categorySuggestion = null;
      touched = true;
    }

    if (row.splitLines?.length) {
      let anyLineCleared = false;
      for (const line of row.splitLines) {
        const disallowed = disallowedSplitLineName(line, amount, session.categories);
        if (disallowed) {
          line.categoryId = null;
          line.categoryName = null;
          anyLineCleared = true;
        }
      }
      if (anyLineCleared) {
        if (row.reviewStatus === 'approved') row.reviewStatus = 'pending';
        touched = true;
      }
    }

    if (touched) changed++;
  }

  return changed;
}
