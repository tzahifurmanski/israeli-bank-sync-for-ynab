// @vitest-environment node
import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ commitReconcile: vi.fn() }));
vi.mock('@/lib/reconcile-commit', () => ({ commitReconcile: mocks.commitReconcile }));

import { POST } from './route';
import { ApiError } from '@/lib/api-errors';

const params = (accountId = 'acct-1'): { params: Promise<{ accountId: string }> } => ({
  params: Promise.resolve({ accountId }),
});

const req = (body?: unknown, headers: Record<string, string> = {}): Request =>
  routeRequest('/api/reconcile/acct-1', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const GOOD = { expectedClearedBalance: -5000, checkedAt: '2026-12-19T11:00:00.000Z' };

beforeEach(() => {
  mocks.commitReconcile.mockReset();
});

describe('POST /api/reconcile/[accountId]', () => {
  it('refuses a cross-site request before reading anything', async () => {
    const res = await POST(req(GOOD, { 'sec-fetch-site': 'cross-site' }), params());

    expect(res.status).toBe(403);
    expect(mocks.commitReconcile).not.toHaveBeenCalled();
  });

  it.each([
    ['no balance', { checkedAt: GOOD.checkedAt }],
    ['a fractional balance', { ...GOOD, expectedClearedBalance: 1.5 }],
    ['a balance beyond the safe integers', { ...GOOD, expectedClearedBalance: 2 ** 60 }],
    ['a text balance', { ...GOOD, expectedClearedBalance: '-5000' }],
    ['no checkedAt', { expectedClearedBalance: -5000 }],
    ['a numeric checkedAt', { ...GOOD, checkedAt: 123 }],
    ['a null balance', { ...GOOD, expectedClearedBalance: null }],
    ['a negative row count', { ...GOOD, expectedRows: -1 }],
    ['a fractional row count', { ...GOOD, expectedRows: 1.5 }],
    ['a row count beyond the safe integers', { ...GOOD, expectedRows: 2 ** 60 }],
    ['a text row count', { ...GOOD, expectedRows: '3' }],
    ['a null row count', { ...GOOD, expectedRows: null }],
    ['a numeric bill date', { ...GOOD, expectedBillingDate: 20261212 }],
    ['a null bill date', { ...GOOD, expectedBillingDate: null }],
  ])('400s %s', async (_name, body) => {
    const res = await POST(req(body), params());

    expect(res.status).toBe(400);
    expect(mocks.commitReconcile).not.toHaveBeenCalled();
  });

  it('400s a body that is not a JSON object', async () => {
    const res = await POST(req([]), params());

    expect(res.status).toBe(400);
    expect(mocks.commitReconcile).not.toHaveBeenCalled();
  });

  it('passes the account id and exactly the known fields to the service and returns its result', async () => {
    const result = {
      reconciled: 3,
      reconciledAt: '2026-12-19T12:00:00.000Z',
      clearedBalance: -5000,
    };
    mocks.commitReconcile.mockResolvedValue(result);

    const res = await POST(req({ ...GOOD, extra: 'ignored' }), params('acct-9'));

    expect(mocks.commitReconcile).toHaveBeenCalledWith('acct-9', GOOD);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(result);
  });

  it.each([0, 3])('passes a row count of %i on', async (expectedRows) => {
    mocks.commitReconcile.mockResolvedValue({ reconciled: expectedRows });

    const res = await POST(req({ ...GOOD, expectedRows }), params());

    expect(res.status).toBe(200);
    expect(mocks.commitReconcile).toHaveBeenCalledWith('acct-1', { ...GOOD, expectedRows });
  });

  it('passes the bill date on', async () => {
    mocks.commitReconcile.mockResolvedValue({ reconciled: 3 });
    const body = { ...GOOD, expectedRows: 3, expectedBillingDate: '2026-12-12' };

    const res = await POST(req(body), params());

    expect(res.status).toBe(200);
    expect(mocks.commitReconcile).toHaveBeenCalledWith('acct-1', body);
  });

  it('shows an ApiError as its status, text and body', async () => {
    mocks.commitReconcile.mockRejectedValue(
      new ApiError(409, 'This account was checked again. Reload the page.', {
        reason: 'checkChanged',
      })
    );

    const res = await POST(req(GOOD), params());

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'This account was checked again. Reload the page.',
      reason: 'checkChanged',
    });
  });

  it.each([
    [
      'billRowsChanged',
      'The rows this bill covers changed in YNAB. Reload the page, or check the balance again.',
    ],
    ['paymentNotCleared', "Mark the card's payment cleared first, on this page."],
  ])('shows the %s refusal as a 409 with its text', async (reason, text) => {
    mocks.commitReconcile.mockRejectedValue(new ApiError(409, text, { reason }));

    const res = await POST(req(GOOD), params());

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: text, reason });
  });

  it('shows a 502 with its counts', async () => {
    mocks.commitReconcile.mockRejectedValue(
      new ApiError(
        502,
        'YNAB did not confirm every row. Run it again: rows already changed stay so.',
        {
          reconciled: 200,
          remaining: 250,
        }
      )
    );

    const res = await POST(req(GOOD), params());

    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ reconciled: 200, remaining: 250 });
  });

  it('turns anything else into the fixed 500 text, never the raw message', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.commitReconcile.mockRejectedValue(new Error('secret path /home/x'));

    const res = await POST(req(GOOD), params());

    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('secret');
  });
});
