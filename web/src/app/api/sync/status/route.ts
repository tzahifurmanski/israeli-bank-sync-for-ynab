import { NextResponse } from 'next/server';
import { getJob } from '@/lib/sync-jobs';
import { refusal } from '@/lib/api-errors';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { redactForLog } from '@sync/log-record';
import type { JobState } from '@sync/sync-events';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Every per-account message is already redacted where it is produced — the worker's
 * `makeEmitter` (sync-cli-core.ts) and the synthetic builders in sync-jobs.ts — so this is
 * the last line, not the first: nothing crosses to the browser un-scrubbed even if a future
 * producer forgets. The screen shows these texts in full, so they get all a log record gets:
 * also without YNAB's or a bank's raw text and an address's query (DECISIONS #180).
 */
function redactJobState(state: JobState): JobState {
  return {
    ...state,
    accounts: state.accounts.map((a) =>
      a.error ? { ...a, error: { ...a.error, message: redactForLog(a.error.message) } } : a
    ),
    // The job-level error (DECISIONS #122) crosses to the browser too.
    ...(state.error
      ? { error: { ...state.error, message: redactForLog(state.error.message) } }
      : {}),
  };
}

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
