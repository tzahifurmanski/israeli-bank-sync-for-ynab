// @vitest-environment node
import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sessionSummary } from '@sync/test-support';
import type { SyncSessionSummary } from '@sync/session-writer';

const mocks = vi.hoisted(() => ({ listSessions: vi.fn() }));
vi.mock('@/lib/session-store', () => ({ listSessions: mocks.listSessions }));

import { GET } from './route';

function summary(overrides: Partial<SyncSessionSummary> = {}): SyncSessionSummary {
  return sessionSummary({
    id: 's1',
    createdAt: '2026-06-01T09:00:00.000Z',
    provider: 'max',
    ynabAccountId: 'acct-max',
    ynabAccountName: 'Max - 7101 (A)',
    status: 'pending_review',
    stats: { totalFetched: 4, matched: 0, pendingMatches: 0, new: 3, skipped: 1 },
    ...overrides,
  });
}

beforeEach(() => {
  mocks.listSessions.mockReset();
});

describe('GET /api/sessions', () => {
  it('returns the listSessions() result as-is', async () => {
    const summaries = [summary(), summary({ id: 's2', provider: 'hapoalim' })];
    mocks.listSessions.mockResolvedValue(summaries);

    const res = await GET(routeRequest('/api/sessions'));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(summaries);
  });

  it('returns an empty array when there are no sessions', async () => {
    mocks.listSessions.mockResolvedValue([]);

    const res = await GET(routeRequest('/api/sessions'));

    expect(await res.json()).toEqual([]);
  });

  it('never echoes the store error message in a 500 — the generic fallback only', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.listSessions.mockRejectedValue(new Error('disk read failed token=hunter22'));

    const res = await GET(routeRequest('/api/sessions'));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to list sessions' });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('returns the fallback 500 message for a non-Error throw', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.listSessions.mockRejectedValue('disk blip');

    const res = await GET(routeRequest('/api/sessions'));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to list sessions' });
    vi.restoreAllMocks();
  });
});

describe('GET /api/sessions?waiting=1 (the review MCP server, DECISIONS #131)', () => {
  const newer = summary({ id: 'max-new', createdAt: '2026-06-03T09:00:00.000Z' });
  const older = summary({ id: 'max-old', createdAt: '2026-06-01T09:00:00.000Z' });
  const cardDone = summary({
    id: 'cal-done',
    provider: 'visaCal',
    ynabAccountId: 'acct-cal',
    ynabAccountName: 'Cal - 7104 (A)',
    status: 'imported',
  });
  const bank = summary({
    id: 'bank-open',
    provider: 'hapoalim',
    ynabAccountId: 'acct-bank',
    ynabAccountName: 'Checking (Alex)',
    status: 'partially_imported',
  });

  it("answers an object holding each account's waiting session only, never a superseded or finished one", async () => {
    mocks.listSessions.mockResolvedValue([newer, cardDone, bank, older]);

    const res = await GET(routeRequest('/api/sessions?waiting=1'));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ waiting: [newer, bank] });
  });

  it('any other value of the parameter keeps the plain list', async () => {
    mocks.listSessions.mockResolvedValue([newer, older]);

    const res = await GET(routeRequest('/api/sessions?waiting=true'));

    expect(await res.json()).toEqual([newer, older]);
  });

  it('is refused like every route when the request comes from another site', async () => {
    mocks.listSessions.mockResolvedValue([newer]);

    const res = await GET(
      routeRequest('/api/sessions?waiting=1', { headers: { 'sec-fetch-site': 'cross-site' } })
    );

    expect(res.status).toBe(403);
    expect(mocks.listSessions).not.toHaveBeenCalled();
  });
});
