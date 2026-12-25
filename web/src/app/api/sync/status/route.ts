import { NextResponse } from 'next/server';
import { getJob } from '@/lib/sync-jobs';
import { refusal } from '@/lib/api-errors';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { redactJobState } from '@/lib/redact-job-state';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/sync/status?job=<id>
 * Returns the current JobState (per-account phase + counts + errors). The real
 * SyncRunner polls this ~1s and maps it to a SyncSnapshot for the /sync screen.
 */
export function GET(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'GET /api/sync/status', () => {
    const jobId = new URL(request.url).searchParams.get('job');
    if (!jobId) {
      return refusal(400, 'job query param is required');
    }
    const state = getJob(jobId);
    if (!state) {
      return refusal(404, 'job not found');
    }
    return NextResponse.json(redactJobState(state));
  });
}
