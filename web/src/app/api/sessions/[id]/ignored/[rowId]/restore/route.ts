import { NextResponse } from 'next/server';
import { mutateSession } from '@/lib/session-store';
import { releaseIgnore } from '@/lib/sync-decisions-store';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { ApiError, errorResponse } from '@/lib/api-errors';
import { providerKey, toMilliunits } from '@sync/matcher';
import { withRowUnIgnored } from '@sync/review-merge';
import type { RestoreRouteResponse } from '@sync/types';

/**
 * POST /api/sessions/[id]/ignored/[rowId]/restore — Un-ignore one row.
 *
 * A row the user Skipped in an earlier finished review is an IGNORE in the decisions ledger, and
 * the sync held it in this session's `ignoredRows` instead of offering it. Restoring drops the
 * ledger entry FIRST (so a failure there changes nothing — no row that looks restored but is
 * still ignored on the next sync), then applies the same pure `withRowUnIgnored` the client store
 * applies: in an open review the row goes back as `pending`; in a finished one (allowed on
 * purpose, DECISIONS #71) it only leaves the ignored list, because nothing is imported from a
 * finished review and the next sync offers the row anyway. `inReview` says which.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; rowId: string }> }
) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/sessions/[id]/ignored/[rowId]/restore', async () => {
    try {
      const { id, rowId } = await params;
      const body = await mutateSession(id, async (session): Promise<RestoreRouteResponse> => {
        const next = withRowUnIgnored(session, rowId);
        if (!next) throw new ApiError(404, 'Ignored row not found');
        const entry = session.ignoredRows!.find((e) => e.row.rowId === rowId)!;

        await releaseIgnore({
          ynabAccountId: session.ynabAccountId,
          providerKey: providerKey(entry.row.provider),
          bankAmount: toMilliunits(entry.row.provider.amount),
          ...(entry.side === 'pending' ? { ynabTransactionId: entry.row.ynabTransaction.id } : {}),
        });

        // `mutateSession` persists the object it handed us, so copy the new state onto it.
        Object.assign(session, next.session);
        return { rowId, side: next.side, inReview: next.inReview };
      });
      return NextResponse.json(body);
    } catch (error) {
      return errorResponse(error, 'Failed to restore the ignored row', {
        notFound: 'Session not found',
      });
    }
  });
}
