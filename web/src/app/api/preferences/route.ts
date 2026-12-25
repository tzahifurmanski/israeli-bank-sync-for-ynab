import { NextResponse } from 'next/server';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { ApiError, errorResponse, parseJsonObjectBody } from '@/lib/api-errors';
import { getPreferences, updatePreferences } from '@/lib/preferences-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/preferences
 * Return the per-user review preferences (defaults to `{ detailsInMemo: false }`).
 */
export async function GET(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'GET /api/preferences', async () => {
    try {
      return NextResponse.json(await getPreferences());
    } catch (error) {
      return errorResponse(error, 'Failed to read preferences');
    }
  });
}

/**
 * PATCH /api/preferences  { detailsInMemo: boolean }
 * Update the per-user review preferences.
 */
export async function PATCH(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'PATCH /api/preferences', async () => {
    try {
      const body = await parseJsonObjectBody(request);
      if (typeof body.detailsInMemo !== 'boolean') {
        throw new ApiError(400, 'detailsInMemo (boolean) is required');
      }
      return NextResponse.json(await updatePreferences({ detailsInMemo: body.detailsInMemo }));
    } catch (error) {
      return errorResponse(error, 'Failed to update preferences');
    }
  });
}
