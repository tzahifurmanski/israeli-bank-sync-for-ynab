// @vitest-environment node
import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ changeCleared: vi.fn() }));
vi.mock('@/lib/reconcile-commit', () => ({ changeCleared: mocks.changeCleared }));

import { POST } from './route';
import { ApiError } from '@/lib/api-errors';

const params = (accountId = 'acct-1'): { params: Promise<{ accountId: string }> } => ({
  params: Promise.resolve({ accountId }),
});

const req = (body?: unknown, headers: Record<string, string> = {}): Request =>
  routeRequest('/api/reconcile/acct-1/cleared', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const GOOD = {
  transactionIds: ['t1', 't2'],
  cleared: 'uncleared',
  checkedAt: '2026-12-19T11:00:00.000Z',
};

beforeEach(() => {
  mocks.changeCleared.mockReset();
});

describe('POST /api/reconcile/[accountId]/cleared', () => {
  it('refuses a cross-site request before reading anything', async () => {
    const res = await POST(req(GOOD, { 'sec-fetch-site': 'cross-site' }), params());

    expect(res.status).toBe(403);
    expect(mocks.changeCleared).not.toHaveBeenCalled();
  });

  it.each([
    ['no ids', { cleared: 'uncleared', checkedAt: GOOD.checkedAt }],
    ['ids that are not an array', { ...GOOD, transactionIds: 't1' }],
    ['an id that is not text', { ...GOOD, transactionIds: ['t1', 2] }],
    ['no cleared value', { transactionIds: ['t1'], checkedAt: GOOD.checkedAt }],
    ['reconciled as the target', { ...GOOD, cleared: 'reconciled' }],
    ['another target', { ...GOOD, cleared: 'pending' }],
    ['no checkedAt', { transactionIds: ['t1'], cleared: 'cleared' }],
    ['a numeric checkedAt', { ...GOOD, checkedAt: 5 }],
  ])('400s %s', async (_name, body) => {
    const res = await POST(req(body), params());

    expect(res.status).toBe(400);
    expect(mocks.changeCleared).not.toHaveBeenCalled();
  });

  it('400s a body that is not a JSON object', async () => {
    const res = await POST(req('x'), params());

    expect(res.status).toBe(400);
    expect(mocks.changeCleared).not.toHaveBeenCalled();
  });

  it.each(['uncleared', 'cleared'])('passes a %s change to the service', async (cleared) => {
    mocks.changeCleared.mockResolvedValue({ changed: 2 });

    const res = await POST(req({ ...GOOD, cleared, extra: 1 }), params('acct-4'));

    expect(mocks.changeCleared).toHaveBeenCalledWith('acct-4', { ...GOOD, cleared });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ changed: 2 });
  });

  it('shows an ApiError as its status, text and body', async () => {
    mocks.changeCleared.mockRejectedValue(
      new ApiError(409, "Check this account's balance first.", { reason: 'noCheck' })
    );

    const res = await POST(req(GOOD), params());

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "Check this account's balance first.",
      reason: 'noCheck',
    });
  });

  it('turns anything else into the fixed 500 text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.changeCleared.mockRejectedValue(new Error('secret'));

    const res = await POST(req(GOOD), params());

    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('secret');
  });
});
