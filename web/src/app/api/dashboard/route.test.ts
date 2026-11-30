// @vitest-environment node
import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { sessionSummary } from '@sync/test-support';
import type { DashAccount, DashMappingInput } from '@sync/dashboard-view';
import type { SyncPlanItem } from '@sync/sync-plan';

// Mock only the two loaders — buildDashboardAccounts/buildSyncPlan run for real, so
// this exercises the route's actual join logic (not just a passthrough).
const mocks = vi.hoisted(() => ({
  loadAccountsConfig: vi.fn(),
  inspectOptionalConfigFiles: vi.fn(),
  listSessions: vi.fn(),
}));
vi.mock('@/lib/accounts-config', () => ({ loadAccountsConfig: mocks.loadAccountsConfig }));
vi.mock('@/lib/config-status', () => ({
  inspectOptionalConfigFiles: mocks.inspectOptionalConfigFiles,
}));
vi.mock('@/lib/session-store', () => ({ listSessions: mocks.listSessions }));

import { GET } from './route';

const MAX_MAPPING: DashMappingInput = {
  ynabAccountId: 'acct-max',
  ynabAccountName: 'Max - 7101 (A)',
  provider: 'max',
  owner: 'Alex',
  kind: 'card',
};

const POALIM_MAPPING: DashMappingInput = {
  ynabAccountId: 'acct-poalim',
  ynabAccountName: 'Checking - Poalim',
  provider: 'hapoalim',
  owner: 'Shared',
  kind: 'bank',
};

const POALIM_SESSION = sessionSummary({
  id: 's1',
  createdAt: '2026-06-01T09:00:00.000Z',
  provider: 'hapoalim',
  ynabAccountId: 'acct-poalim',
  ynabAccountName: 'Checking - Poalim',
  status: 'pending_review',
  stats: { totalFetched: 4, matched: 0, pendingMatches: 1, new: 3, skipped: 0 },
});

const ACCOUNTS_OK = { file: 'config/accounts.json', status: 'ok' } as const;
const RULES_MISSING = {
  file: 'config/provider-rules.json',
  status: 'missing',
  advice: 'No provider rules …',
} as const;

beforeEach(() => {
  mocks.loadAccountsConfig.mockReset();
  mocks.listSessions.mockReset();
  mocks.inspectOptionalConfigFiles.mockReset();
  mocks.inspectOptionalConfigFiles.mockResolvedValue([RULES_MISSING]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GET /api/dashboard', () => {
  it('joins accounts.json with sessions through the real buildDashboardAccounts/buildSyncPlan', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-01T09:05:00.000Z')); // 5 min after the one session

    mocks.loadAccountsConfig.mockResolvedValue({
      budgetName: 'Test Budget',
      mappings: [MAX_MAPPING, POALIM_MAPPING],
      status: ACCOUNTS_OK,
    });
    mocks.listSessions.mockResolvedValue([POALIM_SESSION]);

    const res = await GET(routeRequest('/api/dashboard'));
    const body = (await res.json()) as {
      accounts: DashAccount[];
      plan: SyncPlanItem[];
      budgetName: string;
      configStatus: string;
      configFiles: unknown[];
    };

    expect(res.status).toBe(200);
    expect(body.budgetName).toBe('Test Budget');
    // The config's state rides along: accounts first, then the optional files (DECISIONS #122).
    expect(body.configStatus).toBe('ok');
    expect(body).not.toHaveProperty('configReason');
    expect(body.configFiles).toEqual([ACCOUNTS_OK, RULES_MISSING]);
    // acct-max: no session at all → calm/never-synced, zero pending.
    // acct-poalim: one non-done session → review, pending = new(3) + pendingMatches(1).
    expect(body.accounts).toEqual([
      {
        id: 'acct-max',
        name: 'Max - 7101 (A)',
        provider: 'max',
        kind: 'card',
        owner: 'Alex',
        lastSync: 'never',
        state: 'stale',
        pending: 0,
      },
      {
        id: 'acct-poalim',
        name: 'Checking - Poalim',
        provider: 'hapoalim',
        kind: 'bank',
        owner: 'Shared',
        lastSync: 'just now',
        state: 'review',
        pending: 4,
      },
    ]);
    expect(body.plan).toEqual([
      {
        acct: 'acct-max',
        name: 'Max - 7101 (A)',
        provider: 'max',
        fetched: 0,
        matched: 0,
        neu: 0,
        pending: 0,
      },
      {
        acct: 'acct-poalim',
        name: 'Checking - Poalim',
        provider: 'hapoalim',
        fetched: 4,
        matched: 0,
        neu: 3,
        pending: 1,
      },
    ]);
  });

  it('returns the generic 500 message — never the loader error text — and logs the real error server-side', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.loadAccountsConfig.mockRejectedValue(
      new Error('accounts.json unreadable at /Users/x/config')
    );
    mocks.listSessions.mockResolvedValue([]);

    const res = await GET(routeRequest('/api/dashboard'));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to build dashboard' });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('returns the fallback 500 message for a non-Error throw from listSessions', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.loadAccountsConfig.mockResolvedValue({
      budgetName: 'X',
      mappings: [],
      status: ACCOUNTS_OK,
    });
    mocks.listSessions.mockRejectedValue('disk blip');

    const res = await GET(routeRequest('/api/dashboard'));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to build dashboard' });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});
