import { NextResponse } from 'next/server';
import { getRunningJob } from '@/lib/sync-jobs';
import { redactJobState } from '@/lib/redact-job-state';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/sync/current
 * The job running now (a sync or a balance check), or `{ job: null }`. A page that did not start
 * it (after a reload, or in another tab) uses it to say so and to re-attach. Changes nothing.
 */
export function GET(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'GET /api/sync/current', () => {
    const running = getRunningJob();
    if (!running) return NextResponse.json({ job: null });
    return NextResponse.json({ ...running, job: redactJobState(running.job) });
  });
}
