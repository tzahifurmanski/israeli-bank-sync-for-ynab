import { NextResponse } from 'next/server';
import { mutateAccountsConfig, parseAccountsMutation } from '@/lib/accounts-store';
import { errorResponse, parseJsonObjectBody } from '@/lib/api-errors';
import { observeRoute } from '@/lib/observed-route';
import { requireSameOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/accounts
 * Adds, edits, or removes an account mapping, or sets/removes a `logins` entry in
 * `config/accounts.json` under the process-wide lock. Refuses while a sync or check job runs,
 * validates against `config/accounts.schema.json`, and writes atomically.
 */
export async function POST(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/accounts', async () => {
    try {
      const body = await parseJsonObjectBody(request);
      const mutation = parseAccountsMutation(body);
      return NextResponse.json(await mutateAccountsConfig(mutation));
    } catch (error) {
      return errorResponse(error, 'Failed to update accounts configuration');
    }
  });
}
