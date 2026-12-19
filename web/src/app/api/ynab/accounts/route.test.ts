// @vitest-environment node
import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { YnabClient } from '@ynab-client';

// Derived from the real client's return type (no re-exported `Account` type from
// `@ynab-client` to import directly) so the canned fixture stays honest to the API shape.
type Account = Awaited<ReturnType<YnabClient['getAccounts']>>['accounts'][number];

const mocks = vi.hoisted(() => ({ getAccounts: vi.fn() }));
vi.mock('@/lib/ynab', () => ({
  getYnabClient: () => ({ getAccounts: mocks.getAccounts }),
}));

import { GET } from './route';

function account(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acct-1',
    name: 'Checking - Poalim',
    type: 'checking',
    on_budget: true,
    closed: false,
    balance: 0,
    cleared_balance: 0,
    uncleared_balance: 0,
    transfer_payee_id: 'tp-1',
    deleted: false,
    last_reconciled_at: null,
    ...overrides,
  };
}

beforeEach(() => {
  mocks.getAccounts.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GET /api/ynab/accounts', () => {
  it('drops deleted and closed accounts, mapping the rest to {id, name, transferPayeeId} exactly', async () => {
    mocks.getAccounts.mockResolvedValue({
      accounts: [
        account({ id: 'acct-open', name: 'Checking - Poalim', transfer_payee_id: 'tp-open' }),
        account({ id: 'acct-deleted', deleted: true }),
        account({ id: 'acct-closed', closed: true }),
      ],
    });

    const res = await GET(routeRequest('/api/ynab/accounts'));

    expect(mocks.getAccounts).toHaveBeenCalledWith('last-used');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { id: 'acct-open', name: 'Checking - Poalim', transferPayeeId: 'tp-open' },
    ]);
  });

  it('reads the configured YNAB_BUDGET_ID, the same budget the sync worker uses', async () => {
    vi.stubEnv('YNAB_BUDGET_ID', 'budget-xyz');
    mocks.getAccounts.mockResolvedValue({ accounts: [] });

    await GET(routeRequest('/api/ynab/accounts'));

    expect(mocks.getAccounts).toHaveBeenCalledWith('budget-xyz');
  });

  it('returns an empty array when every account is deleted or closed', async () => {
    mocks.getAccounts.mockResolvedValue({
      accounts: [account({ deleted: true }), account({ closed: true })],
    });

    const res = await GET(routeRequest('/api/ynab/accounts'));

    expect(await res.json()).toEqual([]);
  });

  it('returns the generic 500 — never the client error message — and logs the real error server-side', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.getAccounts.mockRejectedValue(new Error('YNAB API error (401): unauthorized'));

    const res = await GET(routeRequest('/api/ynab/accounts'));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to fetch accounts' });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('returns the fallback 500 message for a non-Error throw', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.getAccounts.mockRejectedValue('network blip');

    const res = await GET(routeRequest('/api/ynab/accounts'));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to fetch accounts' });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});
