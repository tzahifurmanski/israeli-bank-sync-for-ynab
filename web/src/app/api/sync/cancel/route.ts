import { NextResponse } from 'next/server';
import { cancelJob } from '@/lib/sync-jobs';
import { requireSameOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/sync/cancel?job=<id>
 * Group-kills the job's worker process and marks it cancelled. Chromium is in a group of
 * its own: the worker's Puppeteer closes it, or the server reaps it when the worker closes
 * (DECISIONS #84). Idempotent — an unknown/finished job just returns { cancelled: false }
 * (cancelJob guards on the job's status).
 */
export function POST(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  const jobId = new URL(request.url).searchParams.get('job');
  if (!jobId) {
    return NextResponse.json({ error: 'job query param is required' }, { status: 400 });
  }
  return NextResponse.json({ cancelled: cancelJob(jobId) });
}
