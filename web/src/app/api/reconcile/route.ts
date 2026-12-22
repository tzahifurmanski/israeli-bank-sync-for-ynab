import { NextResponse } from 'next/server';
import { buildReconcileView } from '@/lib/reconcile-status';
import { errorResponse } from '@/lib/api-errors';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/reconcile
 * Each configured account's reconciliation state: its stored balance check against YNAB's
 * cleared balance now. Changes nothing (no check is started, no file is written).
 */
export async function GET(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'GET /api/reconcile', async () => {
    try {
      return NextResponse.json({ accounts: await buildReconcileView() });
    } catch (error) {
      return errorResponse(error, 'Failed to read reconciliation state');
    }
  });
}
