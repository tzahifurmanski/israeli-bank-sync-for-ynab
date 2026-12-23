import { NextResponse } from 'next/server';
import { changeCleared } from '@/lib/reconcile-commit';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { ApiError, errorResponse, parseJsonObjectBody } from '@/lib/api-errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/reconcile/[accountId]/cleared  { transactionIds, cleared, checkedAt }
 * Marks rows the account's check lists, compared again with YNAB now, `uncleared` (YNAB-only
 * cleared rows) or `cleared` (rows done at the source, or a card payment its bill waits for) so
 * the balance can match. At most 200 ids; sends only `{ id, cleared }`; a row that is
 * `reconciled`, deleted or not in those lists is a 409 and nothing is sent (DECISIONS #157). The
 * app never changes a `reconciled` row.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ accountId: string }> }
) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/reconcile/[accountId]/cleared', async () => {
    try {
      const { accountId } = await params;
      const body = await parseJsonObjectBody(request);
      const { transactionIds, cleared, checkedAt } = body;
      if (!Array.isArray(transactionIds) || !transactionIds.every((id) => typeof id === 'string')) {
        throw new ApiError(400, 'transactionIds (string[]) is required');
      }
      if (cleared !== 'uncleared' && cleared !== 'cleared') {
        throw new ApiError(400, "cleared must be 'uncleared' or 'cleared'");
      }
      if (typeof checkedAt !== 'string') {
        throw new ApiError(400, 'checkedAt (string) is required');
      }
      const ids: string[] = transactionIds.filter((id): id is string => typeof id === 'string');
      return NextResponse.json(
        await changeCleared(accountId, { transactionIds: ids, cleared, checkedAt })
      );
    } catch (error) {
      return errorResponse(error, 'Failed to change the rows');
    }
  });
}
