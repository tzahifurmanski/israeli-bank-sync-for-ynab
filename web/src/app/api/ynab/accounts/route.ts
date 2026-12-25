import { NextResponse } from 'next/server';
import { getYnabClient } from '@/lib/ynab';
import { getBudgetId } from '@/lib/budget-id';
import { errorResponse } from '@/lib/api-errors';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';

/**
 * Active YNAB accounts for the transfer picker — `{id, name, transferPayeeId}`. The review UI
 * turns a row into an inter-account transfer by setting `payee_id = transferPayeeId` (the
 * account's `transfer_payee_id`).
 */
export async function GET(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'GET /api/ynab/accounts', async () => {
    try {
      const ynabClient = getYnabClient();
      const result = await ynabClient.getAccounts(getBudgetId());

      const accounts = result.accounts
        .filter((a) => !a.deleted && !a.closed)
        .map((a) => ({ id: a.id, name: a.name, transferPayeeId: a.transfer_payee_id }));

      return NextResponse.json(accounts);
    } catch (error) {
      return errorResponse(error, 'Failed to fetch accounts');
    }
  });
}
