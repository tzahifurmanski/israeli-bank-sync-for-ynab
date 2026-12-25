import { NextResponse } from 'next/server';
import { loadSession } from '@/lib/session-store';
import { errorResponse } from '@/lib/api-errors';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'GET /api/sessions/[id]', async () => {
    try {
      const { id } = await params;
      const session = await loadSession(id);
      return NextResponse.json(session);
    } catch (error) {
      return errorResponse(error, 'Failed to load session', { notFound: 'Session not found' });
    }
  });
}
