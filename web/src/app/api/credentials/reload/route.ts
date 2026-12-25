import { NextResponse } from 'next/server';
import { loadCredentials, getCredentialStatus } from '@/lib/credentials';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/credentials/reload
 * Re-runs the ONE read of every login from 1Password — potentially
 * re-prompting the 1Password biometric unlock. This is what the gate's
 * "Unlock 1Password & Retry" (or "Try again") button calls. `loadCredentials` never throws;
 * the response is always the new public status projection.
 */
export async function POST(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/credentials/reload', async () => {
    await loadCredentials();
    return NextResponse.json(getCredentialStatus());
  });
}
