import { beforeEach, describe, it, expect, vi } from 'vitest';
import { routeRequest } from '@/lib/test-support/route-request';
import { GET } from './route';

const jobs = vi.hoisted(() => ({ getRunningJob: vi.fn() }));
vi.mock('@/lib/sync-jobs', () => jobs);

beforeEach(() => jobs.getRunningJob.mockReset());

describe('GET /api/sync/current', () => {
  it('answers null with no running job', async () => {
    jobs.getRunningJob.mockReturnValue(null);
    const res = GET(routeRequest('/api/sync/current'));
    expect(await res.json()).toEqual({ job: null });
  });

  it('answers the running job and its window', async () => {
    const job = { jobId: 'j1', status: 'running', accounts: [] };
    jobs.getRunningJob.mockReturnValue({ job, months: 3 });
    const res = GET(routeRequest('/api/sync/current'));
    expect(await res.json()).toEqual({ job, months: 3 });
  });
});
