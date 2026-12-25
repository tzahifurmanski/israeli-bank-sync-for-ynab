import { NextResponse } from 'next/server';
import { buildReconcileView } from '@/lib/reconcile-status';
import { errorResponse, refusal } from '@/lib/api-errors';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/reconcile
 * Each configured account's reconciliation state: its stored balance check against YNAB's
 * cleared balance now. `?accountId=<id>` gives that account alone and reads no other account's
 * files or rows (`accounts: []` when none has the id, or YNAB does not list it).
 * Changes nothing (no check is started, no file is written).
 */
export async function GET(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'GET /api/reconcile', async () => {
    const ids = new URL(request.url).searchParams.getAll('accountId');
    if (ids.length > 1 || ids[0] === '') {
      return refusal(400, 'accountId must be one non-empty value');
    }
    const [accountId] = ids;
    try {
      const only = accountId === undefined ? undefined : { accountId };
      return NextResponse.json({ accounts: await buildReconcileView({}, only) });
    } catch (error) {
      return errorResponse(error, 'Failed to read reconciliation state');
    }
  });
}
