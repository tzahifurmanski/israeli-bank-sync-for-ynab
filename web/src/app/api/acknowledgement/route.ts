import { NextResponse } from 'next/server';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { ApiError, errorResponse, parseJsonObjectBody } from '@/lib/api-errors';
import {
  acknowledgementTextSha256,
  isYnabAcknowledged,
  recordYnabAcknowledgement,
} from '@/lib/ynab-acknowledgement';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/acknowledgement
 * Whether YNAB's third-party notice has been acknowledged (DECISIONS #158), and the SHA-256 of
 * the notice the server holds now, which the screen sends back with its POST. Changes nothing.
 */
export function GET(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'GET /api/acknowledgement', () => {
    try {
      return NextResponse.json({
        acknowledged: isYnabAcknowledged(),
        textSha256: acknowledgementTextSha256(),
      });
    } catch (error) {
      return errorResponse(error, 'Failed to read the acknowledgement');
    }
  });
}

/**
 * POST /api/acknowledgement  { textSha256: string }
 * Records that the person acknowledged the notice. The hash must be the server's current one: a
 * tab that loaded an older notice (the app was upgraded under it) gets a 409 and shows the new
 * text instead of acknowledging one it never showed.
 */
export async function POST(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/acknowledgement', async () => {
    try {
      const body = await parseJsonObjectBody(request);
      if (typeof body.textSha256 !== 'string') {
        throw new ApiError(400, 'textSha256 (string) is required');
      }
      if (body.textSha256 !== acknowledgementTextSha256()) {
        throw new ApiError(409, 'The notice has changed; read it again');
      }
      await recordYnabAcknowledgement();
      return NextResponse.json({ acknowledged: true });
    } catch (error) {
      return errorResponse(error, 'Failed to record the acknowledgement');
    }
  });
}
