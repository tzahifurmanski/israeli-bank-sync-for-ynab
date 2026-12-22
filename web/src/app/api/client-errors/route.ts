import { NextResponse } from 'next/server';
import { logEvent } from '@sync/log-file';
import { errorResponse, parseJsonObjectBody, refusal } from '@/lib/api-errors';
import { MAX_REPORT_BYTES, parseClientErrorReport } from '@/lib/client-error-report';
import { takeReportSlot } from '@/lib/client-error-limit';
import { observeRoute } from '@/lib/observed-route';
import { requireSameOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/client-errors  { kind, name, page, frames }
 * Records an error nothing caught in the page (DECISIONS #170). The body is a closed shape with
 * no free text (`client-error-report.ts`): an error's message is never sent, and one that is
 * sent anyway is dropped here. Small bodies only, and a limited number a minute.
 */
export async function POST(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/client-errors', async () => {
    try {
      const size = Number(request.headers.get('content-length') ?? NaN);
      if (!(size <= MAX_REPORT_BYTES))
        return refusal(413, 'The report is too large, or does not say its size');
      const report = parseClientErrorReport(await parseJsonObjectBody(request));
      if (!report) return refusal(400, 'Not an error report');
      // Last: only a real report uses up the minute's number.
      if (!takeReportSlot()) return refusal(429, 'Too many error reports');
      const { kind, name, page, frames } = report;
      logEvent('browser.error', {
        msg: `[browser] ${name} on ${page} (${kind})`,
        code: 'BROWSER_ERROR',
        attrs: { kind, name, page, frames: frames.join('\n') },
      });
      return new NextResponse(null, { status: 204 });
    } catch (error) {
      return errorResponse(error, 'Failed to record the error');
    }
  });
}
