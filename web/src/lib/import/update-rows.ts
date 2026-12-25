/**
 * The import's pending-row stage (DECISIONS #135): one update per approved pending
 * row, and, for a row turned into a split, a read-back that proves the split landed.
 *
 * `buildUpdates` is pure. `updatePendingRows` calls YNAB through the client it is handed, which
 * the route takes inside the session lock, and records each update YNAB accepted in the route's
 * `ImportProgress` as it happens.
 */
import type { YnabClient } from '@ynab-client';
import { describeError } from '@/lib/api-errors';
import { getBudgetId } from '@/lib/budget-id';
import {
  assignableCategoryIds,
  stripUnassignableCategories,
  toYnabTransferUpdates,
  toYnabUpdateTransactions,
  type CategorizedPendingMatch,
  type TransferPendingMatch,
} from '@sync/ynab-payloads';
import type {
  SyncSession,
  SyncSessionCategory,
  SyncSessionPendingUpdate,
  YnabUpdateTransaction,
} from '@sync/types';
import { logAccepted } from './attempt';
import type { ImportProgress } from './progress';
import type { PendingPartition, RowError } from './select-rows';

/** The two calls this stage makes. */
export type UpdateClient = Pick<YnabClient, 'updateTransaction' | 'getTransactionById'>;

/**
 * The update bodies, in the order they are sent, and the row each YNAB transaction id belongs
 * to. Regular and `categoryLocked` rows BOTH go through `toYnabUpdateTransactions` in the SAME
 * call — the `categoryLocked` flag on each match selects the body shape, so there is exactly one
 * place that decides this.
 *
 * Still gated by `rowIsApprovable` (the approval gate's last check, as for new rows): a
 * pending row reaching here is a transfer, categoryLocked, plain-categorized, or (now
 * that `PENDING_SPLIT_CONVERSION_SUPPORTED` is true — see splits.ts) a COMPLETE split
 * (`rowIsApprovable` already required it balanced, and its lines all pass the
 * income-only policy) — `toYnabUpdateTransactions` cannot throw for any row that passes the
 * gate, so no per-row build isolation is needed here the way it is for creates. What a 200 from
 * the PUT does NOT prove for a split conversion is handled separately: see the read-back in
 * `sendUpdates`.
 */
export function buildUpdates(
  approved: SyncSessionPendingUpdate[],
  pending: PendingPartition,
  categories: SyncSessionCategory[]
): { updates: YnabUpdateTransaction[]; rowIdOf: Map<string, string> } {
  const regularMatches: CategorizedPendingMatch[] = [...pending.regular, ...pending.locked].map(
    (t) => ({
      provider: { ...t.provider, description: t.payeeName },
      memo: t.memo,
      ynab: t.ynabTransaction,
      categoryId: t.categoryId,
      categoryLocked: t.categoryLocked,
      // Thread a user-authored split through so a pending row can actually become a
      // split-conversion update (gated by `toYnabUpdateTransactions`'s own
      // `allowSplitConversion` default, i.e. `PENDING_SPLIT_CONVERSION_SUPPORTED` — see
      // splits.ts). A `categoryLocked` row might carry stale splitLines from a prior edit;
      // that's harmless here since `categoryLocked` takes precedence inside
      // `toYnabUpdateTransactions` regardless of what else is set.
      ...(t.splitLines?.length ? { splitLines: t.splitLines } : {}),
    })
  );
  const transferMatches: TransferPendingMatch[] = pending.transfers.map((t) => ({
    ynab: t.ynabTransaction,
    // Bank-truth date/amount ride along — for a matched transfer PLACEHOLDER (estimated
    // amount, rule-driven tier) this correction is the whole point of the import.
    provider: t.provider,
    transferPayeeId: t.transferPayeeId!,
    memo: t.memo,
    categoryLocked: t.categoryLocked,
  }));

  // Never write a category the budget can't accept over an existing one — chiefly YNAB's
  // "Split" pseudo-category, which would otherwise target a transaction whose sub-categories
  // the user set by hand. See `stripUnassignableCategories`.
  const updates = stripUnassignableCategories(
    [
      ...toYnabUpdateTransactions(regularMatches, { categories }),
      ...toYnabTransferUpdates(transferMatches),
    ],
    assignableCategoryIds(categories)
  );

  // Map each YNAB transaction id back to its owning rowId for error reporting.
  const rowIdOf = new Map<string, string>();
  for (const t of approved) rowIdOf.set(t.ynabTransaction.id, t.rowId);
  return { updates, rowIdOf };
}

/** Update every approved pending row in YNAB; one error per row that did not fully land. */
export async function updatePendingRows(
  client: UpdateClient,
  session: Pick<SyncSession, 'id' | 'ynabAccountId' | 'categories' | 'budgetId'>,
  approved: SyncSessionPendingUpdate[],
  pending: PendingPartition,
  progress: ImportProgress
): Promise<RowError[]> {
  if (approved.length === 0) return [];
  const { updates, rowIdOf } = buildUpdates(approved, pending, session.categories);
  return sendUpdates(client, session, updates, rowIdOf, progress);
}

async function sendUpdates(
  client: UpdateClient,
  session: Pick<SyncSession, 'id' | 'ynabAccountId' | 'budgetId'>,
  updates: YnabUpdateTransaction[],
  rowIdOf: Map<string, string>,
  progress: ImportProgress
): Promise<RowError[]> {
  const errors: RowError[] = [];
  const budgetId = session.budgetId ?? getBudgetId();
  for (const updateTx of updates) {
    const rowId = rowIdOf.get(updateTx.id) ?? updateTx.id;
    try {
      // Destructure rather than a hand-picked field whitelist: the old whitelist
      // (payee_name/payee_id/category_id/memo/approved) would silently swallow
      // `subtransactions` — a whole feature lost with no error — and any future field would need
      // a matching whitelist edit to ever reach the API. This is type-safe by construction:
      // whatever `YnabUpdateTransaction` carries besides `id` is exactly what gets sent.
      const { id, ...body } = updateTx;
      await client.updateTransaction(budgetId, id, body);
      // YNAB has now durably accepted this update — same "do not retry" reasoning as the
      // batch create, and it applies here even if the split read-back below then finds the split
      // didn't land: the PUT itself still succeeded and changed the row.
      progress.ynabWritten = true;
      progress.updatedIds.push(id);
      // One by one: a server stopped half-way must leave the ids it got to.
      logAccepted(session, 'update', [id]);

      // A pending row being turned into a split (see `PENDING_SPLIT_CONVERSION_SUPPORTED` in
      // splits.ts) needs PROOF the split actually landed, not just a 200: the app's real pending
      // rows carry scheduled-occurrence composite ids (`{uuid}_{date}`), which the live-API probe
      // never exercised (doing so would have converted a real transaction), so a silent no-op —
      // YNAB accepting the PUT but leaving the transaction unsplit — is an open risk. Re-read the
      // transaction and require non-empty `subtransactions` before trusting the update. Only for
      // rows that actually carry `subtransactions` — a plain update stays a single call.
      if (body.subtransactions && body.subtransactions.length > 0) {
        const readBack = await client.getTransactionById(budgetId, id);
        if (
          !readBack.transaction.subtransactions ||
          readBack.transaction.subtransactions.length === 0
        ) {
          errors.push({
            rowId,
            error:
              'YNAB accepted the update but did not apply the split (this transaction may be a scheduled occurrence). Split it in YNAB directly.',
            code: 'IMPORT_SPLIT_NOT_APPLIED',
          });
          continue;
        }
      }

      progress.updated++;
    } catch (error) {
      errors.push({
        rowId,
        error: describeError(error),
        code: 'IMPORT_UPDATE_FAILED',
        cause: error,
      });
    }
  }
  return errors;
}
