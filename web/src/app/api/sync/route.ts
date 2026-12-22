import { NextResponse } from 'next/server';
import { startSyncJob, SyncAlreadyRunningError } from '@/lib/sync-jobs';
import { parseSyncMonths } from '@/lib/sync-months';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { ApiError, errorResponse, parseJsonObjectBody, refusal } from '@/lib/api-errors';

// Spawns a child process (scripts/sync-cli.ts) — must run on the Node runtime.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/sync  { accountIds: string[], months?: number }
 * Starts a real bank-sync job over the given YNAB account ids and returns its id.
 * Poll GET /api/sync/status?job=<id> for live per-account progress.
 * 409s `{ error, jobId, kind }` when a job is already running (`kind` is the running job's: 'sync' or 'check') — the real runner
 * (sync-runner.ts) ATTACHES to that jobId instead of failing, so a double-click,
 * a React Strict-Mode remount, or a second tab never puts two scrapers on the same bank.
 */
export async function POST(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/sync', async () => {
    try {
      const body = await parseJsonObjectBody(request);
      const accountIds = Array.isArray(body.accountIds)
        ? body.accountIds.filter((x): x is string => typeof x === 'string')
        : [];
      if (accountIds.length === 0) {
        return refusal(400, 'accountIds (non-empty string[]) is required');
      }
      const parsed = parseSyncMonths(body.months);
      if (!parsed.ok) {
        return refusal(400, parsed.error);
      }
      const { jobId } = await startSyncJob(accountIds, { months: parsed.months });
      return NextResponse.json({ jobId });
    } catch (error) {
      if (error instanceof SyncAlreadyRunningError) {
        // The runner ATTACHES to this job (sync-runner.ts) — the body must carry its id.
        // A fixed text, not the error's own message: the body is a deliberate, test-pinned shape.
        return errorResponse(
          new ApiError(
            409,
            error.kind === 'check'
              ? 'A balance check is already running'
              : 'A sync is already running',
            { jobId: error.jobId, kind: error.kind }
          ),
          'Failed to start sync'
        );
      }
      return errorResponse(error, 'Failed to start sync');
    }
  });
}
