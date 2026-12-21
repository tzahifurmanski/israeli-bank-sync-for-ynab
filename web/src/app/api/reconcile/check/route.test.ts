// @vitest-environment node
import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ startSyncJob: vi.fn() }));
vi.mock('@/lib/sync-jobs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sync-jobs')>()),
  startSyncJob: mocks.startSyncJob,
}));

import { POST } from './route';
import { ApiError } from '@/lib/api-errors';
import {
  ACKNOWLEDGEMENT_REQUIRED_MESSAGE,
  ACKNOWLEDGEMENT_REQUIRED_STATUS,
} from '@/lib/ynab-acknowledgement';
import { SyncAlreadyRunningError } from '@/lib/sync-jobs';

const req = (body?: unknown, headers: Record<string, string> = {}): Request =>
  routeRequest('/api/reconcile/check', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

beforeEach(() => {
  mocks.startSyncJob.mockReset();
});

describe('POST /api/reconcile/check', () => {
  it("shows startSyncJob's 428 as is while YNAB's notice is not acknowledged (DECISIONS #158)", async () => {
    mocks.startSyncJob.mockRejectedValue(
      new ApiError(ACKNOWLEDGEMENT_REQUIRED_STATUS, ACKNOWLEDGEMENT_REQUIRED_MESSAGE)
    );

    const res = await POST(req({ accountIds: ['a'] }));

    expect(res.status).toBe(428);
    expect(await res.json()).toEqual({ error: ACKNOWLEDGEMENT_REQUIRED_MESSAGE });
  });

  it('refuses a cross-site request before starting a job', async () => {
    const res = await POST(req({ accountIds: ['a'] }, { 'sec-fetch-site': 'cross-site' }));

    expect(res.status).toBe(403);
    expect(mocks.startSyncJob).not.toHaveBeenCalled();
  });

  it.each([[{}], [{ accountIds: [] }], [{ accountIds: [1, null] }]])(
    '400s without a usable accountIds: %j',
    async (body) => {
      const res = await POST(req(body));

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'accountIds (non-empty string[]) is required' });
      expect(mocks.startSyncJob).not.toHaveBeenCalled();
    }
  );

  it('400s a body that is not a JSON object', async () => {
    const res = await POST(req([]));

    expect(res.status).toBe(400);
    expect(mocks.startSyncJob).not.toHaveBeenCalled();
  });

  it('starts a check job over the string ids and returns its id', async () => {
    mocks.startSyncJob.mockResolvedValue({ jobId: 'job-9' });

    const res = await POST(req({ accountIds: ['a', 'b', 7] }));

    expect(mocks.startSyncJob).toHaveBeenCalledTimes(1);
    expect(mocks.startSyncJob).toHaveBeenCalledWith(['a', 'b'], { kind: 'check' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jobId: 'job-9' });
  });

  it('409s with the running job id and its kind so the screen attaches as that kind', async () => {
    mocks.startSyncJob.mockRejectedValue(new SyncAlreadyRunningError('j-sync', 'sync'));

    const res = await POST(req({ accountIds: ['a'] }));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'A sync is already running',
      jobId: 'j-sync',
      kind: 'sync',
    });
  });

  it('409s a check that meets a running check with the check wording', async () => {
    mocks.startSyncJob.mockRejectedValue(new SyncAlreadyRunningError('j-check', 'check'));

    const res = await POST(req({ accountIds: ['a'] }));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'A balance check is already running',
      jobId: 'j-check',
      kind: 'check',
    });
  });

  it('answers any other failure with the generic 500, never the raw message', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.startSyncJob.mockRejectedValue(new Error('spawn failed: ENOENT /secret/path'));

    const res = await POST(req({ accountIds: ['a'] }));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to start balance check' });
  });
});
