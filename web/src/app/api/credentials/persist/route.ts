import { NextResponse } from 'next/server';
import { persistPendingChanges } from '@/lib/credentials';
import { requireSameOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/credentials/persist
 * Retries writing the in-memory bundle back to the 1Password note when a
 * prior `updateBankField` write-back failed and is still `dirty`. Called by
 * the gate's non-blocking "Retry save" banner button.
 */
export function POST(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return NextResponse.json(persistPendingChanges());
}
