/**
 * The import's first stage (DECISIONS #135): which approved rows may go to YNAB, and
 * the error for each one that may not, then the split of what is left by the request body it
 * needs. Pure: no I/O, and the rows are not changed.
 *
 * The import route runs the gate twice, on the new rows and on the pending rows, before it writes
 * anything, and lists the errors of each beside those of its own stage.
 */
import type { ErrorCode } from '@sync/error-codes';
import { isTransferRow, rowIsApprovable } from '@sync/row-approval';
import { isTransferPayeeName } from '@sync/payee-names';
import {
  disallowedCategoryName,
  disallowedSplitLineName,
  incomeOnlyMessage,
} from '@sync/category-policy';
import type {
  ImportRouteResponse,
  SyncSessionCandidate,
  SyncSessionCategory,
  SyncSessionPendingUpdate,
} from '@sync/types';

/** One row's error: as the answer gives it, and what only the records keep (`./attempt.ts`). */
export type RowError = ImportRouteResponse['errors'][number] & {
  code: ErrorCode;
  /** The rows the error stands for, when it is one for a whole batch (`batch-create`). */
  rowIds?: string[];
  /** The caught value. Never set when its message can name a row. */
  cause?: unknown;
};

type ReviewRow = SyncSessionCandidate | SyncSessionPendingUpdate;

/** Why a row may not be sent, or `null` when this check lets it through. */
type RowCheck = (row: ReviewRow, categories: SyncSessionCategory[]) => string | null;

/**
 * A row whose `payeeName` is YNAB's own transfer-payee LABEL ("Transfer : X") but which is NOT
 * actually a transfer (`transferPayeeId` unset) is a lie: sending it as a plain `payee_name`
 * fabricates a bogus external YNAB payee with no mirror transaction (see `isTransferPayeeName`'s
 * doc comment in payee-names.ts), and — worse — the row would then pass the alias-capture filter,
 * persisting `<bank description> → "Transfer : X"` into `config/payee-aliases.json` as the
 * highest-priority rename on every future sync, forever. Reject rather than silently heal, so
 * the user sees the row and either picks a real payee or re-marks it as a transfer.
 * `!isTransferRow(t)` is essential: a GENUINE transfer legitimately carries this exact label (the
 * payee picker mints it) and must still import via `payee_id`.
 */
const transferLookalike: RowCheck = (t) =>
  isTransferRow(t) || !isTransferPayeeName(t.payeeName)
    ? null
    : `Payee "${t.payeeName}" looks like a transfer label, but this row is not marked as a transfer. Pick a real payee name, or re-mark this row as a transfer.`;

/**
 * Last line of defence for the category policy (see `src/sync/category-policy.ts`): never write
 * an income-only category onto an expense, whatever the row's origin — a plain `categoryId`, OR
 * any one of a split's `splitLines`. The row PATCH route REFUSES a disallowed
 * category at write time, so a fresh edit can no longer reach here at all; this guard's remaining
 * job is a session file written before that enforcement existed, or a direct API caller / a
 * future read path that bypasses the PATCH route entirely. `mutateSession`'s read step still
 * separately heals a disallowed PLAIN category (and a disallowed split LINE's category) on every
 * read (`sanitizeSessionCategories`) — but that heal also demotes an `approved` row straight to
 * `pending` with no error reported, which is the exact silent-skip this explicit guard exists to
 * avoid for anything that reaches the import still `approved`. Reject-don't-write: the row is
 * reported and left `approved`, not `imported`, so fixing the category and re-importing just
 * works (errors → `partially_imported`, which is not "done"). A plain `categoryId` check is a
 * no-op for a `null` id (transfers, splits), so it never fires spuriously for those; the
 * split-line check is likewise a no-op for a row with no `splitLines` at all.
 *
 * `categoryLocked`/transfer rows are checked FIRST and always pass — neither ever sends
 * `category_id` or `splitLines` to YNAB (`toYnabUpdateTransactions` checks `categoryLocked`
 * before reading either field, and the transfer builders `toYnabTransferTransactions`/
 * `toYnabTransferUpdates` never read them at all), so a legacy file or a direct API write that
 * left STALE disallowed split lines on such a row would be a false rejection — nothing
 * disallowed would ever reach YNAB. Mirrors `rowIsApprovable`'s own precedence (transfer →
 * categoryLocked → split → category).
 */
function disallowedIn(t: ReviewRow, categories: SyncSessionCategory[]): string | null {
  if (('categoryLocked' in t && t.categoryLocked) || isTransferRow(t)) return null;
  const plain = disallowedCategoryName(t, t.provider.amount, categories);
  if (plain) return plain;
  for (const l of t.splitLines ?? []) {
    const bad = disallowedSplitLineName(l, t.provider.amount, categories);
    if (bad) return bad;
  }
  return null;
}

const disallowedCategory: RowCheck = (t, categories) => {
  const bad = disallowedIn(t, categories);
  return bad ? incomeOnlyMessage(bad, { splitLines: true }) : null;
};

/**
 * A row can still say `approved` while `rowIsApprovable` disagrees — most commonly a legacy
 * session file written before `withApprovalDemotion` existed (src/sync/row-approval.ts), or a
 * direct API write that bypassed `updateTransaction`'s own demotion (the AUTHORITATIVE
 * chokepoint — see its doc comment in web/src/lib/session-store.ts). Report, don't drop: a silent
 * exclusion here is exactly the old bug ("Import 3" landing 2 with a green result, no error
 * anywhere). `NOT_READY` is deliberately generic — a row failing this check has NO more specific
 * reason on file (no category, no transfer, no split at all), unlike the policy/lookalike
 * violations, which always name what's wrong.
 */
export const NOT_READY =
  'Approved but not ready to import — no category, transfer target, or complete split. Re-check the row.';

const notReady: RowCheck = (t, categories) =>
  rowIsApprovable(t, { categories }) ? null : NOT_READY;

/**
 * The checks, one pass each over the rows the earlier ones let through. Order is deliberate, in
 * TWO layers:
 *   1. the lookalike check before the category policy — the lookalike error is the more serious
 *      of the two (it fabricates a payee AND poisons the alias store), so for a doubly-broken row
 *      it wins and only ONE error is reported.
 *   2. `notReady` LAST — it is the catch-all for whatever's left after the two specific checks
 *      have already claimed (and named) their rows, so a row with SOME categorization that's
 *      merely policy-disallowed still gets the specific "income-only"/lookalike message, never
 *      the generic one; only a row with NO categorization at all (or an incomplete split with no
 *      policy violation, e.g. unbalanced) falls through to it. Without this final gate a
 *      `toYnabTransactions` build-error was the only thing standing between an unready NEW row
 *      and a silent drop — technically an error, but an unfriendly raw one; a PENDING row had no
 *      such backstop at all (a bare `.filter(rowIsApprovable)` used to just drop it).
 * Each pass reports its rows in session order, so the errors list every lookalike first, then
 * every policy violation, then every row that is not ready.
 */
const CHECKS: RowCheck[] = [transferLookalike, disallowedCategory, notReady];

/** The approved rows that pass every check, and one error per approved row that does not. */
export function approvedForImport<T extends ReviewRow>(
  rows: T[],
  categories: SyncSessionCategory[]
): { rows: T[]; errors: RowError[] } {
  const errors: RowError[] = [];
  let kept = rows.filter((t) => t.reviewStatus === 'approved');
  for (const check of CHECKS) {
    kept = kept.filter((t) => {
      const error = check(t, categories);
      if (error === null) return true;
      errors.push({ rowId: t.rowId, error, code: 'IMPORT_ROW_REFUSED' });
      return false;
    });
  }
  return { rows: kept, errors };
}

/** New rows by request body: a transfer creates with `payee_id` and no category. */
export function partitionNewRows(rows: SyncSessionCandidate[]): {
  regular: SyncSessionCandidate[];
  transfers: SyncSessionCandidate[];
} {
  return {
    regular: rows.filter((t) => !isTransferRow(t)),
    transfers: rows.filter((t) => isTransferRow(t)),
  };
}

/**
 * Pending rows by request body. Transfer pendings set `payee_id` (no category/payee_name) so
 * YNAB converts the existing transaction into a transfer. Non-transfer pendings split further:
 * `categoryLocked` rows (the EXISTING YNAB transaction is itself a split, or carries a category
 * the budget can no longer accept) get payee/memo/approved ONLY, never category_id or
 * subtransactions, since touching that would clobber the user's own sub-categories; genuinely
 * regular rows keep payee_name + category.
 */
export interface PendingPartition {
  transfers: SyncSessionPendingUpdate[];
  regular: SyncSessionPendingUpdate[];
  locked: SyncSessionPendingUpdate[];
}

export function partitionPendingRows(rows: SyncSessionPendingUpdate[]): PendingPartition {
  const nonTransfer = rows.filter((t) => !isTransferRow(t));
  return {
    transfers: rows.filter((t) => isTransferRow(t)),
    regular: nonTransfer.filter((t) => !t.categoryLocked),
    locked: nonTransfer.filter((t) => t.categoryLocked),
  };
}
