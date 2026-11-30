// @vitest-environment node
import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ cancelJob: vi.fn() }));
vi.mock('@/lib/sync-jobs', () => ({ cancelJob: mocks.cancelJob }));

import { POST } from './route';

function req(qs = '', headers?: Record<string, string>): Request {
  return routeRequest(`/api/sync/cancel${qs}`, { method: 'POST', ...(headers ? { headers } : {}) });
}

beforeEach(() => {
  mocks.cancelJob.mockReset();
});

describe('POST /api/sync/cancel', () => {
  it('rejects a cross-site request before cancelling', async () => {
    const res = POST(req('?job=job-1', { 'sec-fetch-site': 'cross-site' }));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'cross-origin request rejected' });
    expect(mocks.cancelJob).not.toHaveBeenCalled();
  });

  it('400s with the exact message when the job query param is missing', async () => {
    const res = POST(req());

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'job query param is required' });
    expect(mocks.cancelJob).not.toHaveBeenCalled();
  });

  it('passes through cancelJob() === false for an unknown/finished job', async () => {
    mocks.cancelJob.mockReturnValue(false);

    const res = POST(req('?job=unknown-job'));

    expect(mocks.cancelJob).toHaveBeenCalledWith('unknown-job');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cancelled: false });
  });

  it('passes through cancelJob() === true for a live job', async () => {
    mocks.cancelJob.mockReturnValue(true);

    const res = POST(req('?job=job-1'));

    expect(mocks.cancelJob).toHaveBeenCalledWith('job-1');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cancelled: true });
  });
});
