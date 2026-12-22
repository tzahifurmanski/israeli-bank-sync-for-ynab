import { NextResponse } from 'next/server';
import { persistPendingChanges } from '@/lib/credentials';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/credentials/persist
 * Retries writing the in-memory OneZero token and phone to the token item (DECISIONS #162,
 * never the credentials note) when a prior `updateBankField` write failed and is still
 * `dirty`. Called by the gate's non-blocking "Retry save" banner button.
 */
export function POST(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/credentials/persist', () => {
    return NextResponse.json(persistPendingChanges());
  });
}
