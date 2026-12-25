import { NextResponse } from 'next/server';
import { mutateSession, scheduleSessionPrune } from '@/lib/session-store';
import { getYnabClient } from '@/lib/ynab';
import { getBudgetId } from '@/lib/budget-id';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { ApiError, errorResponse } from '@/lib/api-errors';
import { storeNoticesField } from '@/lib/store-notices';
import {
  approvedForImport,
  partitionNewRows,
  partitionPendingRows,
} from '@/lib/import/select-rows';
import { buildCreates, createNewRows } from '@/lib/import/create-rows';
import { updatePendingRows } from '@/lib/import/update-rows';
import { foldImportResults, type ImportOutcome } from '@/lib/import/fold-results';
import { captureImportOutcome } from '@/lib/import/captures';
import { logImportCompleted, logImportOutcome, logImportStarted } from '@/lib/import/attempt';
import { startImportProgress, unsavedImportError, ynabMayHoldWrites } from '@/lib/import/progress';
import { isSessionDone } from '@sync/types';
import { logEvent } from '@sync/log-file';

/**
 * `POST /api/sessions/[id]/import`: write a session's approved rows to YNAB.
 *
 * The handler is the sequence; each stage is a module under `web/src/lib/import/` (DECISIONS
 * #135). The guard first; then the whole import, YNAB round-trips included, inside ONE
 * `mutateSession` callback, under the session lock, so a row PATCH sent while an import is in
 * flight queues behind it instead of being overwritten by the import's stale in-memory snapshot
 * (mutateSession's doc comment in session-store.ts has the "lock wraps only the write" history);
 * then the captures, strictly after that callback's write; then the answer.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/sessions/[id]/import', async () => {
    try {
      const { id } = await params;

      // What YNAB has accepted so far, written by the stages as it happens. Declared out here
      // because a failed session save rejects `mutateSession`: nothing the callback returns
      // reaches the catch below, only what it recorded along the way.
      const progress = startImportProgress();

      // The callback computes what the captures need but never runs them: YNAB has already
      // accepted the writes by the time the file is saved, so a capture for a save that then
      // failed would describe an import the file does not show.
      let outcome: ImportOutcome;
      try {
        outcome = await mutateSession(id, async (session) => {
          if (isSessionDone(session.status)) {
            // No skipWrite() — a thrown callback never writes (see mutateSession's doc comment).
            if (session.superseded) {
              throw new ApiError(409, 'Session was superseded by a newer sync', {
                reason: 'superseded',
              });
            }
            throw new ApiError(409, 'Session has already been imported', {
              reason: 'alreadyImported',
            });
          }
          const currentBudgetId = getBudgetId();
          if (session.budgetId !== undefined && session.budgetId !== currentBudgetId) {
            throw new ApiError(
              409,
              `Session was synced against a different YNAB budget (${session.budgetId}) than the current budget (${currentBudgetId}). Re-sync the account or switch YNAB_BUDGET_ID back to import it.`,
              { reason: 'budgetMismatch' },
              { logAs: 'Session was synced against a different YNAB budget' }
            );
          }
          const ynabClient = getYnabClient();

          // The approval gate, on both lists, before anything is written.
          const newRows = approvedForImport(session.newTransactions, session.categories);
          const pendingRows = approvedForImport(session.pendingUpdates, session.categories);

          // New rows: the bodies, one batch create and its read-back.
          const built = buildCreates(partitionNewRows(newRows.rows), session);
          logImportStarted(session, {
            creates: built.payloads.length,
            updates: pendingRows.rows.length,
          });
          const created = await createNewRows(ynabClient, session, built, progress);

          // Pending rows: one update each (a split conversion is read back).
          const pending = partitionPendingRows(pendingRows.rows);
          const updateErrors = await updatePendingRows(
            ynabClient,
            session,
            pendingRows.rows,
            pending,
            progress
          );

          // The rows, the status and the answer. Errors keep the order the stages met them.
          const folded = foldImportResults(
            session,
            {
              newRows: newRows.rows,
              pendingRows: pendingRows.rows,
              pending,
              built,
              created,
              errors: [
                ...newRows.errors,
                ...built.errors,
                ...created.errors,
                ...pendingRows.errors,
                ...updateErrors,
              ],
            },
            progress
          );
          logImportOutcome(folded);
          return folded;
        });
      } catch (error) {
        // After a write YNAB accepted (or may have), the generic 500 would read as "safe to retry".
        if (ynabMayHoldWrites(progress)) throw unsavedImportError(id, progress, error);
        throw error;
      }

      logImportCompleted(outcome);

      // The session file is written: record the aliases and the ledger entries (DECISIONS #134).
      const { notices, ledgerCaptured } = await captureImportOutcome(outcome, Date.now());

      // Whether the ledger has this session's reconciliations and ignores now, on the session
      // itself (`ledgerCaptured`, DECISIONS #134): a later close of the session retries the capture
      // only when it did not go through. A second, small locked write, after the captures like they
      // are after the first. Best effort: when it cannot be saved the field stays as it was, and a
      // later close retries the capture, which is idempotent per entry.
      try {
        await mutateSession(id, (session, ctx) => {
          if (session.ledgerCaptured === ledgerCaptured) ctx.skipWrite();
          else session.ledgerCaptured = ledgerCaptured;
        });
      } catch (error) {
        logEvent('import.capture_unrecorded', {
          msg: `[import] session ${id}: could not record whether the ledger capture went through (non-fatal)`,
          code: 'SESSION_NOT_SAVED',
          error,
          sessionId: id,
        });
      }

      // Housekeeping in the background: never delays or fails this response (DECISIONS #125).
      scheduleSessionPrune('import');
      return NextResponse.json({ ...outcome.body, ...storeNoticesField(notices) });
    } catch (error) {
      return errorResponse(error, 'Failed to import transactions', {
        notFound: 'Session not found',
      });
    }
  });
}
