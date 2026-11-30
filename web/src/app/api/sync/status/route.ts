import { NextResponse } from 'next/server';
import { getJob } from '@/lib/sync-jobs';
import { requireSameOrigin } from '@/lib/origin-guard';
import { redact } from '@sync/redact';
import type { JobState } from '@sync/sync-events';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Every per-account message is already redacted where it is produced — the worker's
 * `makeEmitter` (sync-cli-core.ts) and the synthetic builders in sync-jobs.ts — so this is
 * the last line, not the first: nothing crosses to the browser un-scrubbed even if a future
 * producer forgets.
 */
function redactJobState(state: JobState): JobState {
  return {
    ...state,
    accounts: state.accounts.map((a) =>
      a.error ? { ...a, error: { ...a.error, message: redact(a.error.message) } } : a
    ),
    // The job-level error (DECISIONS #122) crosses to the browser too.
    ...(state.error ? { error: { ...state.error, message: redact(state.error.message) } } : {}),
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

  const jobId = new URL(request.url).searchParams.get('job');
  if (!jobId) {
    return NextResponse.json({ error: 'job query param is required' }, { status: 400 });
  }
  const state = getJob(jobId);
  if (!state) {
    return NextResponse.json({ error: 'job not found' }, { status: 404 });
  }
  return NextResponse.json(redactJobState(state));
}
