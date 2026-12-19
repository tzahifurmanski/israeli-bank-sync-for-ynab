import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { YnabClient } from '../../mcp-servers/ynab/src/ynab-client.js';
import { DEMO_YNAB_TOKEN } from '../sync/demo-mode.js';
import { createDemoYnabModel, transferPayeeIdOf } from './demo-ynab.js';
import { DEMO_ACCOUNTS } from './demo-dataset.js';
import { DEMO_BUDGET_ID, startYnabStandIn, type YnabStandIn } from './ynab-stand-in.js';

/**
 * The demo's stand-in YNAB (DECISIONS #129), driven over real loopback HTTP by the real
 * `YnabClient` the worker and the web routes use: each endpoint the app calls, the demo token
 * gate, YNAB's error shapes, and that state changes (an import) are what the next read sees.
 */

const TODAY = '2026-06-15';
const checking = DEMO_ACCOUNTS.find((a) => a.key === 'checking')!;
const savings = DEMO_ACCOUNTS.find((a) => a.key === 'savings')!;

let standIn: YnabStandIn;
let client: YnabClient;

const raw = (
  path: string,
  init: RequestInit & { token?: string | null } = {}
): Promise<Response> => {
  const { token = DEMO_YNAB_TOKEN, ...rest } = init;
  return fetch(`${standIn.baseUrl}${path}`, {
    ...rest,
    headers: {
      'content-type': 'application/json',
      ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
    },
  });
};

beforeEach(async () => {
  standIn = await startYnabStandIn({ model: createDemoYnabModel(TODAY), token: DEMO_YNAB_TOKEN });
  client = new YnabClient({ accessToken: DEMO_YNAB_TOKEN, baseUrl: `${standIn.baseUrl}/v1` });
});

afterEach(async () => {
  await standIn.close();
});

describe('the reads the worker makes', () => {
  it('listens on 127.0.0.1 only', () => {
    expect(standIn.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('serves accounts, closed ones flagged, with their transfer payees', async () => {
    const { accounts } = await client.getAccounts('last-used');
    expect(accounts.map((a) => a.name)).toContain('Checking (OZ)');
    expect(accounts.find((a) => a.name === 'Old Card - 7109')?.closed).toBe(true);
    expect(accounts.find((a) => a.id === savings.id)?.transfer_payee_id).toBe(
      transferPayeeIdOf('savings')
    );
  });

  it('serves categories with their hidden and deleted flags, and Ready to Assign', async () => {
    const { category_groups } = await client.getCategories('last-used');
    const all = category_groups.flatMap((g) => g.categories);
    expect(all.find((c) => c.name === 'Inflow: Ready to Assign')).toBeDefined();
    expect(all.find((c) => c.name === '📼 Old Subscriptions')?.hidden).toBe(true);
    expect(all.find((c) => c.name === 'Retired Bill')?.deleted).toBe(true);
    expect(category_groups.find((g) => g.name === 'Archive')?.hidden).toBe(true);
  });

  it('serves payees, transfer payees included', async () => {
    const { payees } = await client.getPayees(DEMO_BUDGET_ID);
    expect(payees.map((p) => p.name)).toEqual(
      expect.arrayContaining(['Harbor Pizza', 'Transfer : Savings (OZ)'])
    );
  });

  it('serves transactions since a day, for the budget and for one account', async () => {
    const all = await client.getTransactions('last-used', { sinceDate: '2026-01-01' });
    const recent = await client.getTransactions('last-used', { sinceDate: '2026-06-01' });
    const account = await client.getTransactions('last-used', {
      accountId: checking.id,
      sinceDate: '2026-01-01',
    });
    expect(all.transactions.length).toBeGreaterThan(recent.transactions.length);
    expect(recent.transactions.every((t) => t.date >= '2026-06-01')).toBe(true);
    expect(account.transactions.every((t) => t.account_id === checking.id)).toBe(true);
    expect(account.transactions.map((t) => t.id)).toContain('pending-power');
    const unbounded = await client.getTransactions('last-used');
    expect(unbounded.transactions).toHaveLength(all.transactions.length);
  });

  it('serves splits with the Split pseudo-category and their lines', async () => {
    const { transaction } = await client.getTransactionById('last-used', 'h-split-1');
    expect(transaction.category_name).toBe('Split');
    expect(transaction.subtransactions.map((s) => s.category_id)).toEqual([
      'cat-household',
      'cat-groceries',
    ]);
  });
});

describe('the writes the import route makes', () => {
  it('creates transactions, and answers a reserved import id as a duplicate', async () => {
    const tx = {
      account_id: checking.id,
      date: '2026-06-10',
      amount: -12500,
      payee_name: 'Harbor Pizza',
      category_id: 'cat-dining',
      import_id: 'ys:oneZero:260610.1.-12500',
      cleared: 'cleared' as const,
      approved: false,
    };
    const first = await client.createTransactions('last-used', [tx]);
    expect(first.transaction_ids).toHaveLength(1);
    expect(first.duplicate_import_ids).toEqual([]);
    expect(first.transactions?.[0]?.import_id).toBe(tx.import_id);

    const again = await client.createTransactions('last-used', [tx]);
    expect(again).toMatchObject({ transaction_ids: [], duplicate_import_ids: [tx.import_id] });

    const seen = await client.getTransactions('last-used', { accountId: checking.id });
    expect(seen.transactions.filter((t) => t.import_id === tx.import_id)).toHaveLength(1);
  });

  it('creates a transfer by payee id, with no category', async () => {
    const created = await client.createTransactions('last-used', [
      {
        account_id: checking.id,
        date: '2026-06-10',
        amount: -2000000,
        payee_id: transferPayeeIdOf('savings'),
      },
    ]);
    const { transaction } = await client.getTransactionById(
      'last-used',
      created.transaction_ids[0]!
    );
    expect(transaction).toMatchObject({ transfer_account_id: savings.id, category_id: null });
  });

  it('creates a split with no category of its own', async () => {
    const created = await client.createTransactions('last-used', [
      {
        account_id: checking.id,
        date: '2026-06-10',
        amount: -480000,
        payee_name: 'מגה בית',
        category_id: null,
        subtransactions: [
          { amount: -300000, category_id: 'cat-household' },
          { amount: -180000, category_id: 'cat-groceries' },
        ],
      },
    ]);
    const { transaction } = await client.getTransactionById(
      'last-used',
      created.transaction_ids[0]!
    );
    expect(transaction.subtransactions).toHaveLength(2);
  });

  it('updates a pending transaction, but never its import id, and not a split’s date', async () => {
    const updated = await client.updateTransaction('last-used', 'pending-power', {
      date: '2026-06-07',
      amount: -312450,
      memo: 'bank',
      import_id: 'ys:never',
    });
    expect(updated.transaction).toMatchObject({
      date: '2026-06-07',
      amount: -312450,
      memo: 'bank',
      import_id: null,
    });
    const split = await client.updateTransaction('last-used', 'h-split-1', { date: '2026-06-01' });
    expect(split.transaction.date).not.toBe('2026-06-01');
  });

  it('answers an unknown transaction with YNAB’s 404', async () => {
    await expect(client.getTransactionById('last-used', 'nope')).rejects.toThrow(
      'YNAB API error (404): Resource not found'
    );
    await expect(client.updateTransaction('last-used', 'nope', { memo: 'x' })).rejects.toThrow(
      'YNAB API error (404)'
    );
  });

  it('refuses a create on an account or category the budget does not have', async () => {
    await expect(
      client.createTransactions('last-used', [
        { account_id: 'nope', date: '2026-06-10', amount: 1 },
      ])
    ).rejects.toThrow('YNAB API error (400): unknown account_id');
  });
});

describe('the bulk cleared PATCH', () => {
  it('answers 200 and a later read shows the rows reconciled', async () => {
    const before = await client.getTransactions('last-used');
    const ids = before.transactions
      .filter((t) => t.cleared !== 'reconciled' && t.subtransactions.length === 0)
      .slice(0, 2)
      .map((t) => t.id);
    expect(ids).toHaveLength(2);
    const res = await raw('/v1/budgets/last-used/transactions', {
      method: 'PATCH',
      body: JSON.stringify({ transactions: ids.map((id) => ({ id, cleared: 'reconciled' })) }),
    });
    expect(res.status).toBe(200);
    const after = await client.getTransactions('last-used');
    expect(after.transactions.filter((t) => ids.includes(t.id)).map((t) => t.cleared)).toEqual([
      'reconciled',
      'reconciled',
    ]);
  });

  it('works through the real client, and an unknown id is YNAB’s 404', async () => {
    await expect(
      client.updateTransactions('last-used', [{ id: 'nope', cleared: 'reconciled' }])
    ).rejects.toThrow('YNAB API error (404)');
  });

  it('answers 400 to a body without a transactions array, and 405 to PUT on the collection', async () => {
    const bad = await raw('/v1/budgets/last-used/transactions', {
      method: 'PATCH',
      body: '{"transactions":1}',
    });
    expect(bad.status).toBe(400);
    expect((await raw('/v1/budgets/last-used/transactions', { method: 'PUT' })).status).toBe(405);
  });
});

describe('what it refuses', () => {
  it('answers 401 to a request without the demo token, and keeps no token', async () => {
    const none = await raw('/v1/budgets/last-used/accounts', { token: null });
    const other = await raw('/v1/budgets/last-used/accounts', { token: 'a-real-looking-token' });
    expect([none.status, other.status]).toEqual([401, 401]);
    expect(await other.json()).toEqual({
      error: { id: '401', name: 'unauthorized', detail: 'Unauthorized' },
    });
    expect(JSON.stringify(standIn.requests)).not.toContain('a-real-looking-token');
    expect(standIn.requests.map((r) => [r.authorized, r.status])).toEqual([
      [false, 401],
      [false, 401],
    ]);
  });

  it.each([
    ['an unknown budget', '/v1/budgets/other/accounts'],
    ['a path outside the API', '/v2/whatever'],
    ['a budget with nothing after it', '/v1/budgets/last-used'],
    ['an endpoint the app never calls', '/v1/budgets/last-used/months'],
    ['a deeper path', '/v1/budgets/last-used/transactions/a/b'],
  ])('answers 404 to %s', async (_label, path) => {
    const res = await raw(path);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { id: '404', name: 'not_found' } });
  });

  it.each([
    ['DELETE', '/v1/budgets/last-used/transactions/pending-power'],
    ['DELETE', '/v1/budgets/last-used/transactions'],
    ['POST', '/v1/budgets/last-used/accounts/x/transactions'],
  ])('answers 405 to %s %s', async (method, path) => {
    expect((await raw(path, { method })).status).toBe(405);
  });

  it('answers 400 to a body that is not JSON or not the right shape, and a bad since_date', async () => {
    const statuses = await Promise.all([
      raw('/v1/budgets/last-used/transactions', { method: 'POST', body: '{' }),
      raw('/v1/budgets/last-used/transactions', { method: 'POST', body: '{"transactions":1}' }),
      raw('/v1/budgets/last-used/transactions/pending-power', { method: 'PUT', body: '{}' }),
      raw('/v1/budgets/last-used/transactions?since_date=yesterday'),
    ]);
    expect(statuses.map((r) => r.status)).toEqual([400, 400, 400, 400]);
  });

  it('answers 413 to an oversized body', async () => {
    const res = await raw('/v1/budgets/last-used/transactions', {
      method: 'POST',
      body: JSON.stringify({ transactions: [], pad: 'x'.repeat(1_100_000) }),
    });
    expect(res.status).toBe(413);
  });

  it('records each request it answered', async () => {
    await client.getAccounts('last-used');
    expect(standIn.requests).toEqual([
      { method: 'GET', path: '/v1/budgets/last-used/accounts', authorized: true, status: 200 },
    ]);
  });
});

describe('ports', () => {
  it('listens on a port it is given', async () => {
    const probe = await startYnabStandIn({ model: createDemoYnabModel(TODAY), token: 't' });
    const port = probe.port;
    await probe.close();
    const fixed = await startYnabStandIn({ model: createDemoYnabModel(TODAY), token: 't', port });
    try {
      expect(fixed.port).toBe(port);
    } finally {
      await fixed.close();
    }
  });

  it('rejects when the port is taken', async () => {
    await expect(
      startYnabStandIn({ model: createDemoYnabModel(TODAY), token: 't', port: standIn.port })
    ).rejects.toThrow(/EADDRINUSE/);
  });
});

describe('what the stand-in never offers', () => {
  it("has no way to make a create fail: the model's test-only failure hook is not reachable", () => {
    // `YnabModel#failNextCreate` exists for the scenario harness's in-process model (DECISIONS
    // #128's retry scenarios). Nothing a page or a request sends to the demo may arm it.
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src', 'demo', 'ynab-stand-in.ts'),
      'utf8'
    );
    expect(source).not.toMatch(/failNextCreate|nextCreateFailure|CreateFailureTiming/);
  });
});
