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

describe('GET /api/sync/current, error texts', () => {
  it("takes out what a log record would, as the status route does: YNAB's own text", async () => {
    const job = {
      jobId: 'j1',
      status: 'running',
      accounts: [],
      error: { type: 'unknown', message: 'YNAB API error (400): payee Corner Shop' },
    };
    jobs.getRunningJob.mockReturnValue({ job, months: 1 });
    const res = GET(routeRequest('/api/sync/current'));
    const body = (await res.json()) as { job: { error: { message: string } } };
    expect(body.job.error.message).toBe("YNAB API error (400): [YNAB's text left out]");
  });
});
