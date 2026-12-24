// @vitest-environment node
import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { applyEvent, initJobState } from '@sync/job-state';
import { jobErrorEvent } from '@sync/sync-events';
import { itemAt } from '@sync/test-support';

const mocks = vi.hoisted(() => ({ getJob: vi.fn() }));
vi.mock('@/lib/sync-jobs', () => ({ getJob: mocks.getJob }));

import { GET } from './route';

function req(qs = ''): Request {
  return routeRequest(`/api/sync/status${qs}`);
}

beforeEach(() => {
  mocks.getJob.mockReset();
});

describe('GET /api/sync/status', () => {
  it('400s with the exact message when the job query param is missing', async () => {
    const res = GET(req());

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'job query param is required' });
    expect(mocks.getJob).not.toHaveBeenCalled();
  });

  it('404s with the exact message when the job is unknown', async () => {
    mocks.getJob.mockReturnValue(null);

    const res = GET(req('?job=unknown-job'));

    expect(mocks.getJob).toHaveBeenCalledWith('unknown-job');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'job not found' });
  });

  it('returns the JobState passthrough (deep-equal) for a known job', async () => {
    // A real, pure JobState — no need to hand-fabricate the shape.
    const state = initJobState('job-1', [
      { accountId: 'acct-max', name: 'Max - 7101 (A)', provider: 'max' },
      { accountId: 'acct-poalim', name: 'Checking - Poalim', provider: 'hapoalim' },
    ]);
    mocks.getJob.mockReturnValue(state);

    const res = GET(req('?job=job-1'));

    expect(mocks.getJob).toHaveBeenCalledWith('job-1');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(state);
  });

  it('redacts every per-account error message on the way out (defence in depth behind the worker-side redaction)', async () => {
    const state = initJobState('job-1', [
      { accountId: 'acct-max', name: 'Max - 7101 (A)', provider: 'max' },
      { accountId: 'acct-poalim', name: 'Checking - Poalim', provider: 'hapoalim' },
    ]);
    state.accounts[0] = {
      ...itemAt(state.accounts, 0),
      phase: 'error',
      error: { type: 'auth', message: 'login failed: password=hunter22' },
    };
    mocks.getJob.mockReturnValue(state);

    const res = GET(req('?job=job-1'));

    const body = (await res.json()) as typeof state;
    expect(body.accounts[0]?.error?.message).toBe('login failed: password=[redacted]');
    expect(body.accounts[1]).toEqual(state.accounts[1]); // an account without an error is untouched
  });

  it('redacts the job-level error too: a job that failed before any account ran (DECISIONS #122)', async () => {
    const state = applyEvent(
      initJobState('job-2', []),
      jobErrorEvent('config', 'config/accounts.json: password=hunter22')
    );
    mocks.getJob.mockReturnValue(state);

    const body = (await GET(req('?job=job-2')).json()) as typeof state;

    expect(body).toEqual({
      jobId: 'job-2',
      status: 'error',
      accounts: [],
      error: { type: 'config', message: 'config/accounts.json: password=[redacted]' },
    });
  });

  it("takes out what a log record would: YNAB's own text and an address's query", async () => {
    mocks.getJob.mockReturnValue(
      applyEvent(
        initJobState('job-3', []),
        jobErrorEvent('unknown', 'YNAB API error (400): payee Corner Shop')
      )
    );
    const first = (await GET(req('?job=job-3')).json()) as { error: { message: string } };
    expect(first.error.message).toBe("YNAB API error (400): [YNAB's text left out]");

    mocks.getJob.mockReturnValue(
      applyEvent(initJobState('job-4', [{ accountId: 'a' }]), {
        v: 1,
        accountId: 'a',
        type: 'account-error',
        errorType: 'network',
        message: 'request to https://bank.example/api?account=123456 failed',
      })
    );
    const second = (await GET(req('?job=job-4')).json()) as {
      accounts: Array<{ error: { message: string } }>;
    };
    expect(second.accounts[0]?.error.message).toBe(
      'request to https://bank.example/api?[left out] failed'
    );
  });
});
