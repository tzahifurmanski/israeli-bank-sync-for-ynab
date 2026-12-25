// @vitest-environment node
import fs from 'fs';
import os from 'os';
import path from 'path';
import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { reconcileCheck, itemAt } from '@sync/test-support';
import { CHECKS_DIR, RECONCILED_DIR } from '@sync/reconcile-check-io';
import type { SyncAccountMapping } from '@/lib/accounts-config';

const mocks = vi.hoisted(() => ({
  loadSyncAccounts: vi.fn(),
  getAccounts: vi.fn(),
  root: { dir: '' },
}));
vi.mock('@/lib/accounts-config', () => ({ loadSyncAccounts: mocks.loadSyncAccounts }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => ({ getAccounts: mocks.getAccounts }) }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => mocks.root.dir }));

import { GET } from './route';

const map = (id: string): SyncAccountMapping => ({
  ynabAccountId: id,
  ynabAccountName: `Account ${id}`,
  provider: 'max',
});
const ynabAccount = (id: string, cleared: number, lastReconciledAt?: string | null) => ({
  id,
  cleared_balance: cleared,
  ...(lastReconciledAt === undefined ? {} : { last_reconciled_at: lastReconciledAt }),
});

function writeCheck(id: string, over: Parameters<typeof reconcileCheck>[0]): void {
  const dir = path.join(mocks.root.dir, ...CHECKS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify(reconcileCheck({ ynabAccountId: id, ...over }))
  );
}

beforeEach(() => {
  mocks.root.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-route-'));
  mocks.loadSyncAccounts.mockReset();
  mocks.getAccounts.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(mocks.root.dir, { recursive: true, force: true });
});

describe('GET /api/reconcile', () => {
  it("returns each mapped account's state", async () => {
    const fresh = new Date().toISOString();
    mocks.loadSyncAccounts.mockResolvedValue({
      ok: true,
      mappings: [map('a-match'), map('a-off'), map('a-nobal'), map('a-none'), map('a-gone')],
    });
    mocks.getAccounts.mockResolvedValue({
      accounts: [
        ynabAccount('a-match', -5_000, '2026-05-01T00:00:00.000Z'),
        ynabAccount('a-off', -2_000),
        ynabAccount('a-nobal', 0),
        ynabAccount('a-none', 7_000, null),
        ynabAccount('unmapped', 1),
      ],
    });
    writeCheck('a-match', { checkedAt: fresh, providerBalanceMilli: -5_000 });
    writeCheck('a-off', { checkedAt: fresh, providerBalanceMilli: -5_000 });
    writeCheck('a-nobal', { checkedAt: fresh, providerBalanceMilli: null });

    const res = await GET(routeRequest('/api/reconcile'));

    expect(res.status).toBe(200);
    const { accounts } = (await res.json()) as {
      accounts: {
        ynabAccountId: string;
        ynabAccountName: string;
        provider: string;
        state: string;
        differenceMilli: number | null;
        liveClearedMilli: number;
        lastReconciledAt: string | null;
        check: { ynabAccountId: string } | null;
      }[];
    };
    // An account YNAB no longer lists is left out; an unmapped YNAB account is never shown.
    expect(accounts.map((a) => [a.ynabAccountId, a.state, a.differenceMilli])).toEqual([
      ['a-match', 'matches', 0],
      ['a-off', 'mismatch', 3_000],
      ['a-nobal', 'noBalance', null],
      ['a-none', 'notChecked', null],
    ]);
    const first = itemAt(accounts, 0);
    expect(first).toMatchObject({
      ynabAccountName: 'Account a-match',
      provider: 'max',
      liveClearedMilli: -5_000,
      lastReconciledAt: '2026-05-01T00:00:00.000Z',
    });
    expect(first.check?.ynabAccountId).toBe('a-match');
    expect(itemAt(accounts, 3)).toMatchObject({ lastReconciledAt: null, check: null });
  });

  it('reports a reconciled account with the time of its record', async () => {
    const dir = path.join(mocks.root.dir, ...RECONCILED_DIR);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'a-done.json'),
      JSON.stringify({
        schemaVersion: 1,
        ynabAccountId: 'a-done',
        reconciledAt: new Date().toISOString(),
        clearedBalanceMilli: -5_000,
      })
    );
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [map('a-done')] });
    mocks.getAccounts.mockResolvedValue({ accounts: [ynabAccount('a-done', -5_000)] });
    writeCheck('a-done', {
      checkedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
      providerBalanceMilli: -5_000,
    });

    const res = await GET(routeRequest('/api/reconcile'));

    const { accounts } = (await res.json()) as {
      accounts: { state: string; reconciledAt: string | null }[];
    };
    expect(itemAt(accounts, 0).state).toBe('reconciled');
    expect(typeof itemAt(accounts, 0).reconciledAt).toBe('string');
  });

  it('reports a check older than an hour as stale', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [map('a-old')] });
    mocks.getAccounts.mockResolvedValue({ accounts: [ynabAccount('a-old', -5_000)] });
    writeCheck('a-old', { checkedAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString() });

    const res = await GET(routeRequest('/api/reconcile'));

    const { accounts } = (await res.json()) as { accounts: { state: string }[] };
    expect(itemAt(accounts, 0).state).toBe('stale');
  });

  it('answers a broken accounts file with its own message, never a 500', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({
      ok: false,
      reason: 'invalid',
      message: 'config/accounts.json is not valid JSON. Edit it.',
    });

    const res = await GET(routeRequest('/api/reconcile'));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'config/accounts.json is not valid JSON. Edit it.' });
    expect(mocks.getAccounts).not.toHaveBeenCalled();
  });

  it('refuses a cross-site request before reading anything', async () => {
    const res = await GET(
      routeRequest('/api/reconcile', { headers: { 'sec-fetch-site': 'cross-site' } })
    );

    expect(res.status).toBe(403);
    expect(mocks.loadSyncAccounts).not.toHaveBeenCalled();
    expect(mocks.getAccounts).not.toHaveBeenCalled();
  });

  it('gives only the account the query names', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [map('a-1'), map('a-2')] });
    mocks.getAccounts.mockResolvedValue({
      accounts: [ynabAccount('a-1', 0), ynabAccount('a-2', 0)],
    });

    const res = await GET(routeRequest('/api/reconcile?accountId=a-2'));

    expect(res.status).toBe(200);
    const { accounts } = (await res.json()) as { accounts: { ynabAccountId: string }[] };
    expect(accounts.map((a) => a.ynabAccountId)).toEqual(['a-2']);
  });

  it.each(['accountId=', 'accountId=a-1&accountId=a-2'])(
    'refuses ?%s before reading anything',
    async (query) => {
      const res = await GET(routeRequest(`/api/reconcile?${query}`));

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'accountId must be one non-empty value' });
      expect(mocks.loadSyncAccounts).not.toHaveBeenCalled();
      expect(mocks.getAccounts).not.toHaveBeenCalled();
    }
  );

  it('never writes', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [map('a-1')] });
    mocks.getAccounts.mockResolvedValue({ accounts: [ynabAccount('a-1', 0)] });
    writeCheck('a-1', { checkedAt: new Date().toISOString() });
    const writes = [
      vi.spyOn(fs, 'writeFileSync'),
      vi.spyOn(fs, 'appendFileSync'),
      vi.spyOn(fs, 'mkdirSync'),
      vi.spyOn(fs, 'rmSync'),
      vi.spyOn(fs, 'renameSync'),
      vi.spyOn(fs.promises, 'writeFile'),
      vi.spyOn(fs.promises, 'rename'),
      vi.spyOn(fs.promises, 'mkdir'),
      vi.spyOn(fs.promises, 'rm'),
      vi.spyOn(fs.promises, 'unlink'),
      vi.spyOn(fs.promises, 'appendFile'),
    ];

    const res = await GET(routeRequest('/api/reconcile'));

    expect(res.status).toBe(200);
    for (const spy of writes) expect(spy).not.toHaveBeenCalled();
  });
});
