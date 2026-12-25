import { NextResponse } from 'next/server';
import { serverBuildStamp } from '@/lib/app-build';
import { getCredentialStatus } from '@/lib/credentials';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/credentials/status
 * Returns the public credential-status projection ONLY (status, error info,
 * dirty/persist info, bank item names) — never the bundle or any field value.
 * Polled by `credentials-gate.tsx` while status is unloaded/loading, and
 * re-fetched once after a reload/persist action.
 *
 * It also carries `build`, the build this server runs (a commit and a time, or `next dev`;
 * DECISIONS #140): `npm run app` probes this route, and compares it with the checkout to say
 * that an app already running is out of date. No path, no secret. Changes nothing.
 */
export function GET(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'GET /api/credentials/status', () => {
    const build = serverBuildStamp();
    return NextResponse.json(
      build === null ? getCredentialStatus() : { ...getCredentialStatus(), build }
    );
  });
}
