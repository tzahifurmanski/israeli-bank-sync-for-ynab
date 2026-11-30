// @vitest-environment node
import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { session } from '@sync/test-support';
import { ApiError } from '@/lib/api-errors';
import type { SyncSession } from '@sync/types';

// Mock only the I/O boundary. The route is GET-only (the session-level status PATCH was dead
// code and was deleted), so a bare `loadSession` mock is all it needs.
const mocks = vi.hoisted(() => ({ loadSession: vi.fn() }));
vi.mock('@/lib/session-store', () => ({ loadSession: mocks.loadSession }));

import { GET } from './route';

function callGet(id = 's1') {
  return GET(routeRequest(`/api/sessions/${id}`), {
    params: Promise.resolve({ id }),
  });
}

beforeEach(() => {
  mocks.loadSession.mockReset();
});

describe('GET /api/sessions/[id]', () => {
  it('returns the loadSession() result as-is', async () => {
    const full: SyncSession = session({ id: 's1', provider: 'max' });
    mocks.loadSession.mockResolvedValue(full);

    const res = await callGet('s1');

    expect(mocks.loadSession).toHaveBeenCalledWith('s1');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(full);
  });

  it('returns 404 {error: "Session not found"} when the error message contains ENOENT', async () => {
    mocks.loadSession.mockRejectedValue(new Error("ENOENT: no such file or directory 'x.json'"));

    const res = await callGet('missing');

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Session not found' });
  });

  it('renders an ApiError with its own status and message (an invalid id is a 400 that does not echo it)', async () => {
    mocks.loadSession.mockRejectedValue(new ApiError(400, 'Invalid session id'));

    const res = await callGet('../etc');

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid session id' });
  });

  it('never echoes the store error message in a 500 — the generic fallback only', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.loadSession.mockRejectedValue(new Error('disk read failed token=hunter22'));

    const res = await callGet('s1');

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to load session' });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('returns the fallback 500 message for a non-Error throw', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.loadSession.mockRejectedValue('plain string failure');

    const res = await callGet('s1');

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to load session' });
    vi.restoreAllMocks();
  });
});
