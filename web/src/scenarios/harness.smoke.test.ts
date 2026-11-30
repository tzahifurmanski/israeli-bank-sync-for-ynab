// @vitest-environment node
/**
 * Smoke test for the cross-layer scenario harness itself . Pins down the fixture's own contract — temp layout + cleanup, the
 * FakeYnab gotchas the real routes depend on, the origin guard through a real
 * route, and the pinned/steppable clock — before any scenario test relies on it.
 */
import { access } from 'node:fs/promises';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { importSession } from './harness/routes';
import { T0, advanceMinutes } from './harness/clock';

describe('scenario harness smoke', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('lays out config/ and data/sessions/ under a fresh temp root', async () => {
    expect(await s.exists('config/provider-rules.json')).toBe(true);
    expect(await s.exists('config/category-rules.json')).toBe(true);
    expect(await s.exists('config/payee-aliases.example.json')).toBe(true);
    expect(await s.exists('config/payee-aliases.json')).toBe(false);
    expect(await s.exists('config/accounts.json')).toBe(false);
    expect(await s.listSessionFiles()).toEqual([]);
  });

  it('removes the whole temp root on cleanup', async () => {
    const { root } = s;
    await s.cleanup();
    await expect(access(root)).rejects.toThrow();
  });

  it('FakeYnab treats a repeated import_id as a duplicate, even across a delete', async () => {
    const create = () =>
      s.ynab.createTransactions('last-used', [
        {
          account_id: 'aa000001-0000-4000-8000-000000000001',
          date: '2026-05-01',
          amount: -1000,
          payee_name: 'X',
          category_id: 'cat-groceries',
          import_id: 'ys:max:x',
        },
      ]);

    const first = await create();
    expect(first.transaction_ids).toHaveLength(1);

    const second = await create();
    expect(second).toEqual({ transaction_ids: [], duplicate_import_ids: ['ys:max:x'] });

    const [createdId] = first.transaction_ids;
    if (!createdId) throw new Error('expected a created transaction id');
    await s.ynab.deleteTransaction('last-used', createdId);

    const third = await create();
    expect(third).toEqual({ transaction_ids: [], duplicate_import_ids: ['ys:max:x'] });
  });

  it('FakeYnab 404s a single-transaction GET for a deleted or unknown row', async () => {
    const created = await s.ynab.createTransactions('last-used', [
      {
        account_id: 'aa000001-0000-4000-8000-000000000001',
        date: '2026-05-01',
        amount: -500,
        payee_name: 'Y',
        category_id: 'cat-groceries',
      },
    ]);
    const [id] = created.transaction_ids;
    if (!id) throw new Error('expected a created transaction id');
    await s.ynab.deleteTransaction('last-used', id);

    await expect(s.ynab.getTransactionById('last-used', id)).rejects.toThrow(
      'YNAB API error (404): Resource not found'
    );
    await expect(s.ynab.getTransactionById('last-used', 'nope')).rejects.toThrow(
      'YNAB API error (404): Resource not found'
    );
  });

  it('FakeYnab#getTransactions filters by account, sinceDate, and excludes deleted rows', async () => {
    s.ynab.seed({
      id: 'a',
      account_id: 'aa000001-0000-4000-8000-000000000001',
      date: '2026-04-01',
      amount: -100,
    });
    s.ynab.seed({
      id: 'b',
      account_id: 'aa000001-0000-4000-8000-000000000001',
      date: '2026-05-15',
      amount: -200,
    });
    s.ynab.seed({
      id: 'c',
      account_id: 'aa000003-0000-4000-8000-000000000003',
      date: '2026-05-15',
      amount: -300,
    });
    const created = await s.ynab.createTransactions('last-used', [
      {
        account_id: 'aa000001-0000-4000-8000-000000000001',
        date: '2026-05-20',
        amount: -400,
        payee_name: 'D',
        category_id: 'cat-groceries',
      },
    ]);
    const [deletedId] = created.transaction_ids;
    if (!deletedId) throw new Error('expected a created transaction id');
    await s.ynab.deleteTransaction('last-used', deletedId);

    const { transactions } = await s.ynab.getTransactions('last-used', {
      accountId: 'aa000001-0000-4000-8000-000000000001',
      sinceDate: '2026-05-01',
    });
    expect(transactions.map((t) => t.id)).toEqual(['b']);
  });

  it('rejects a cross-origin import POST with the exact 403 body', async () => {
    const res = await importSession('anything', { origin: 'https://evil.example' });
    expect(res).toEqual({ status: 403, body: { error: 'cross-origin request rejected' } });
  });

  it('pins the scenario clock at T0 and advances it in whole minutes', () => {
    expect(new Date().toISOString()).toBe(T0);
    advanceMinutes(10);
    expect(new Date().toISOString()).toBe('2026-06-01T09:10:00.000Z');
  });
});
