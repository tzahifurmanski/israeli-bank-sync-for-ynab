import { NextResponse } from 'next/server';
import { commitReconcile } from '@/lib/reconcile-commit';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { ApiError, errorResponse, parseJsonObjectBody } from '@/lib/api-errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/reconcile/[accountId]  { expectedClearedBalance, checkedAt, expectedRows? }
 * Marks the account's `cleared` YNAB rows `reconciled`, when its stored check is fresh, is the
 * one the page showed, and the provider's balance, the request's balance, YNAB's cleared balance
 * and the sum of its rows are all equal now (DECISIONS #157). A card's check is compared again
 * with YNAB first, and only the rows up to its bill are marked, never more of them than
 * `expectedRows`, the count the page showed. Sends only `{ id, cleared }`. A
 * refusal is a 409 `{ error, reason }`; YNAB not confirming every row is a 502
 * `{ error, reconciled, remaining }`.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ accountId: string }> }
) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/reconcile/[accountId]', async () => {
    try {
      const { accountId } = await params;
      const body = await parseJsonObjectBody(request);
      const { expectedClearedBalance, checkedAt, expectedRows } = body;
      if (
        typeof expectedClearedBalance !== 'number' ||
        !Number.isSafeInteger(expectedClearedBalance)
      ) {
        throw new ApiError(400, 'expectedClearedBalance (integer milliunits) is required');
      }
      if (typeof checkedAt !== 'string') {
        throw new ApiError(400, 'checkedAt (string) is required');
      }
      if (
        expectedRows !== undefined &&
        (typeof expectedRows !== 'number' ||
          !Number.isSafeInteger(expectedRows) ||
          expectedRows < 0)
      ) {
        throw new ApiError(400, 'expectedRows must be a non-negative integer');
      }
      return NextResponse.json(
        await commitReconcile(accountId, {
          expectedClearedBalance,
          checkedAt,
          ...(expectedRows === undefined ? {} : { expectedRows }),
        })
      );
    } catch (error) {
      return errorResponse(error, 'Failed to reconcile the account');
    }
  });
}
