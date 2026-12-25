// @vitest-environment node
import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock only the one edge this route calls out to — `startSyncJob` itself is covered
// separately (sync-jobs.test.ts). This exercises the route's real validation
// (`requireSameOrigin`, `accountIds` filtering, `parseSyncMonths`) end to end.
const mocks = vi.hoisted(() => ({
  startSyncJob: vi.fn(),
}));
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

function req(body?: unknown, headers?: Record<string, string>): Request {
  return routeRequest('/api/sync', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

beforeEach(() => {
  mocks.startSyncJob.mockReset();
});

describe('POST /api/sync', () => {
  it("shows startSyncJob's 428 as is while YNAB's notice is not acknowledged (DECISIONS #158)", async () => {
    mocks.startSyncJob.mockRejectedValue(
      new ApiError(ACKNOWLEDGEMENT_REQUIRED_STATUS, ACKNOWLEDGEMENT_REQUIRED_MESSAGE)
    );

    const res = await POST(req({ accountIds: ['a'] }));

    expect(res.status).toBe(428);
    expect(await res.json()).toEqual({ error: ACKNOWLEDGEMENT_REQUIRED_MESSAGE });
  });

  it('rejects a cross-site request before starting a job', async () => {
    const res = await POST(req({ accountIds: ['a'] }, { 'sec-fetch-site': 'cross-site' }));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'cross-origin request rejected' });
    expect(mocks.startSyncJob).not.toHaveBeenCalled();
  });

  it('400s with the exact message when accountIds is missing', async () => {
    const res = await POST(req({}));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'accountIds (non-empty string[]) is required' });
  });

  it('400s with the exact message when accountIds is an empty array', async () => {
    const res = await POST(req({ accountIds: [] }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'accountIds (non-empty string[]) is required' });
  });

  it('400s with the exact message when accountIds contains only non-string entries', async () => {
    const res = await POST(req({ accountIds: [123, null, true] }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'accountIds (non-empty string[]) is required' });
  });

  it('400s "Invalid JSON body" for an unparseable body, without starting a job or echoing the input', async () => {
    const res = await POST(
      routeRequest('/api/sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'not json{{{',
      })
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON body' });
    expect(mocks.startSyncJob).not.toHaveBeenCalled();
  });

  it.each([['null'], ['[]'], ['"text"'], ['42']])(
    '400s (not a 500) for a JSON body that is not an object: %s',
    async (raw) => {
      const res = await POST(
        routeRequest('/api/sync', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: raw,
        })
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Request body must be a JSON object' });
      expect(mocks.startSyncJob).not.toHaveBeenCalled();
    }
  );

  it('400s with the exact message when months is out of range', async () => {
    const res = await POST(req({ accountIds: ['a'], months: 13 }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'months must be an integer between 1 and 12' });
  });

  it('400s with the exact message when months is not an integer', async () => {
    const res = await POST(req({ accountIds: ['a'], months: 2.5 }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'months must be an integer between 1 and 12' });
  });

  it('calls startSyncJob once with the string-filtered ids and parsed months, returning the jobId', async () => {
    mocks.startSyncJob.mockResolvedValue({ jobId: 'job-1' });

    const res = await POST(req({ accountIds: ['a', 'b', 42, null], months: 3 }));

    expect(mocks.startSyncJob).toHaveBeenCalledTimes(1);
    expect(mocks.startSyncJob).toHaveBeenCalledWith(['a', 'b'], { months: 3 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jobId: 'job-1' });
  });

  it('omits months from the options when the client sends none', async () => {
    mocks.startSyncJob.mockResolvedValue({ jobId: 'job-1' });

    await POST(req({ accountIds: ['a'] }));

    expect(mocks.startSyncJob).toHaveBeenCalledWith(['a'], { months: undefined });
  });

  it('returns the generic 500 — never the raw message, and never a "Session not found" 404 for a spawn ENOENT', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.startSyncJob.mockRejectedValue(new Error('spawn failed: ENOENT'));

    const res = await POST(req({ accountIds: ['a'] }));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to start sync' });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('returns the 500 fallback message for a non-Error throw', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.startSyncJob.mockRejectedValue('plain string failure');

    const res = await POST(req({ accountIds: ['a'] }));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to start sync' });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('409s with the running job id when a sync is already running — the runner attaches to it', async () => {
    mocks.startSyncJob.mockRejectedValue(new SyncAlreadyRunningError('j-running'));

    const res = await POST(req({ accountIds: ['a'] }));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'A sync is already running',
      jobId: 'j-running',
      kind: 'sync',
    });
  });

  it('409s with the kind of the running job, so a check is attached as a check', async () => {
    mocks.startSyncJob.mockRejectedValue(new SyncAlreadyRunningError('j-check', 'check'));

    const res = await POST(req({ accountIds: ['a'] }));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'A balance check is already running',
      jobId: 'j-check',
      kind: 'check',
    });
  });

  describe('windows validation', () => {
    it('passes valid non-overlapping windows within 12 months through to startSyncJob, sorted by start', async () => {
      mocks.startSyncJob.mockResolvedValue({ jobId: 'j-win' });
      const today = new Date().toISOString().slice(0, 10);
      const earlier = new Date(Date.now() - 86_400_000 * 30).toISOString().slice(0, 10);
      const windows = {
        a: [
          { start: today, end: today },
          { start: earlier, end: earlier },
        ],
      };

      const res = await POST(
        req({ accountIds: ['a'], windows, priorSessionIds: { a: '2025-10-01T00-00-00_max_a' } })
      );

      expect(res.status).toBe(200);
      expect(mocks.startSyncJob).toHaveBeenCalledWith(['a'], {
        months: undefined,
        windows: {
          a: [
            { start: earlier, end: earlier },
            { start: today, end: today },
          ],
        },
        priorSessionIds: { a: '2025-10-01T00-00-00_max_a' },
      });
    });

    it('passes valid priorSessionIds through to startSyncJob and rejects invalid ones', async () => {
      mocks.startSyncJob.mockResolvedValue({ jobId: 'j-prior' });
      const res = await POST(
        req({
          accountIds: ['a'],
          priorSessionIds: { a: '2025-10-01T00-00-00_max_a' },
        })
      );
      expect(res.status).toBe(200);
      expect(mocks.startSyncJob).toHaveBeenCalledWith(['a'], {
        months: undefined,
        windows: undefined,
        priorSessionIds: { a: '2025-10-01T00-00-00_max_a' },
      });

      const badRes = await POST(
        req({
          accountIds: ['a'],
          priorSessionIds: { a: '../escape' },
        })
      );
      expect(badRes.status).toBe(400);
    });

    it('400s when windows is not a plain object', async () => {
      const res = await POST(req({ accountIds: ['a'], windows: [] }));
      expect(res.status).toBe(400);
    });

    it('400s when an account windows array is empty', async () => {
      const res = await POST(req({ accountIds: ['a'], windows: { a: [] } }));
      expect(res.status).toBe(400);
    });

    it('400s when a window has start > end or invalid date', async () => {
      const res = await POST(
        req({ accountIds: ['a'], windows: { a: [{ start: '2026-05-10', end: '2026-05-01' }] } })
      );
      expect(res.status).toBe(400);
    });

    it('400s when windows come with no partial session to complete', async () => {
      const today = new Date().toISOString().slice(0, 10);
      const res = await POST(
        req({ accountIds: ['a'], windows: { a: [{ start: today, end: today }] } })
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain('priorSessionIds.a');
      expect(mocks.startSyncJob).not.toHaveBeenCalled();
    });

    it('does not date-limit a retry of the oldest window, which the lookback moves past at midnight', async () => {
      mocks.startSyncJob.mockResolvedValue({ jobId: 'j-old' });
      const res = await POST(
        req({
          accountIds: ['a'],
          windows: { a: [{ start: '2000-01-01', end: '2000-02-01' }] },
          priorSessionIds: { a: '2025-10-01T00-00-00_max_a' },
        })
      );
      // The worker refuses dates that are not the named session's missing ones (before any sign-in).
      expect(res.status).toBe(200);
    });

    it('400s when windows for an account overlap', async () => {
      const today = new Date().toISOString().slice(0, 10);
      const res = await POST(
        req({
          accountIds: ['a'],
          windows: {
            a: [
              { start: today, end: today },
              { start: today, end: today },
            ],
          },
          priorSessionIds: { a: '2025-10-01T00-00-00_max_a' },
        })
      );
      expect(res.status).toBe(400);
    });

    it('400s when an account has more than 12 windows', async () => {
      const today = new Date().toISOString().slice(0, 10);
      const many = Array.from({ length: 13 }, () => ({ start: today, end: today }));
      const res = await POST(
        req({
          accountIds: ['a'],
          windows: { a: many },
          priorSessionIds: { a: '2025-10-01T00-00-00_max_a' },
        })
      );
      expect(res.status).toBe(400);
    });
  });
});
