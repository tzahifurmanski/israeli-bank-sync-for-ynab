import { NextResponse } from 'next/server';
import { waitingSessions } from '@sync/waiting-session';
import { listSessions } from '@/lib/session-store';
import { errorResponse } from '@/lib/api-errors';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';

/**
 * GET /api/sessions — every session summary, newest first.
 *
 * GET /api/sessions?waiting=1 — `{ waiting: [...] }`: only each account's waiting session
 * (`waitingSessions`, the one rule `/review` and the dashboard use), for a client with no account
 * list of its own: the review MCP server (DECISIONS #131). An object, not a bare array, so that
 * client can tell this build from an older one that ignores the parameter. Reads only, like
 * every GET.
 */
export async function GET(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'GET /api/sessions', async () => {
    try {
      const sessions = await listSessions();
      // Only the query string is read from the URL; the host never is (see `./lib/host-guard`).
      if (new URL(request.url).searchParams.get('waiting') === '1') {
        return NextResponse.json({ waiting: waitingSessions(sessions) });
      }
      return NextResponse.json(sessions);
    } catch (error) {
      // listSessions never throws ENOENT (it skips unreadable files and treats a missing dir as
      // empty) — no notFound mapping here.
      return errorResponse(error, 'Failed to list sessions');
    }
  });
}
