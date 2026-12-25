import { NextResponse } from 'next/server';
import { updateTransaction } from '@/lib/session-store';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { ApiError, errorResponse, parseJsonBody } from '@/lib/api-errors';
import { sanitizeRowUpdate } from '@/lib/sanitize-row-update';

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string; rowId: string }> }
) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'PATCH /api/sessions/[id]/transaction/[rowId]', async () => {
    try {
      const { id, rowId } = await params;

      const raw = await parseJsonBody(request);

      // Parse (not cast) the body . Every field is checked against its declared type
      // and `reviewStatus` against the `CLIENT_REVIEW_STATUSES` whitelist (no `imported`); unknown keys are dropped.
      const parsed = sanitizeRowUpdate(raw);
      if (!parsed.ok) {
        throw new ApiError(400, 'Invalid row update', { problems: parsed.problems });
      }
      const body = parsed.update;

      // Every check that needs the session (finished / imported / category policy / picker set /
      // split rules) runs INSIDE `updateTransaction`'s lock, against the session it just read — a
      // copy loaded here, before the lock, could be stale by the time the write happens.
      // A comparison only. No field from the snapshot goes into the update.
      const session = await updateTransaction(id, rowId, body, parsed.undoIfUnchanged);

      // Return the updated transaction row
      const updatedTx =
        session.newTransactions.find((t) => t.rowId === rowId) ??
        session.pendingUpdates.find((t) => t.rowId === rowId);

      return NextResponse.json(updatedTx);
    } catch (error) {
      return errorResponse(error, 'Failed to update transaction', {
        notFound: 'Session not found',
      });
    }
  });
}
