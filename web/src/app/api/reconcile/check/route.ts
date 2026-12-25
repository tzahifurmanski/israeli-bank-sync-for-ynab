import { NextResponse } from 'next/server';
import { startSyncJob, SyncAlreadyRunningError } from '@/lib/sync-jobs';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { ApiError, errorResponse, parseJsonObjectBody, refusal } from '@/lib/api-errors';

// Spawns a child process (scripts/sync-cli.ts) — must run on the Node runtime.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/reconcile/check  { accountIds: string[] }
 * Starts a balance-check job (it reads each account's provider balance and rows; it writes
 * nothing to YNAB and creates no session) and returns its id. Progress and cancel are the sync's:
 * `GET /api/sync/status?job=<id>` and `POST /api/sync/cancel`. 409s `{ error, jobId, kind }` when
 * a job is already running, so the screen attaches to it as the kind it is.
 */
export async function POST(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/reconcile/check', async () => {
    try {
      const body = await parseJsonObjectBody(request);
      const accountIds = Array.isArray(body.accountIds)
        ? body.accountIds.filter((x): x is string => typeof x === 'string')
        : [];
      if (accountIds.length === 0) {
        return refusal(400, 'accountIds (non-empty string[]) is required');
      }
      const { jobId } = await startSyncJob(accountIds, { kind: 'check' });
      return NextResponse.json({ jobId });
    } catch (error) {
      if (error instanceof SyncAlreadyRunningError) {
        return errorResponse(
          new ApiError(
            409,
            error.kind === 'check'
              ? 'A balance check is already running'
              : 'A sync is already running',
            { jobId: error.jobId, kind: error.kind }
          ),
          'Failed to start balance check'
        );
      }
      return errorResponse(error, 'Failed to start balance check');
    }
  });
}
