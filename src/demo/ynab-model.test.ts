import { describe, expect, it } from '@jest/globals';
import {
  assertYnabModelTypes,
  CREATE_TIMEOUT_MESSAGE,
  SPLIT_PSEUDO_CATEGORY_ID,
  YnabModel,
} from './ynab-model.js';
import { createDemoYnabModel, demoBudget, transferPayeeIdOf } from './demo-ynab.js';
import { DEMO_ACCOUNTS } from './demo-dataset.js';

/**
 * The in-memory YNAB model the scenario suite and the demo's stand-in share (DECISIONS #129).
 * The scenario suite covers its use by the routes; this covers each behaviour on its own.
 */

const checking = DEMO_ACCOUNTS.find((a) => a.key === 'checking')!.id;
const model = (opts = {}): YnabModel => new YnabModel(demoBudget(), opts);

describe('YnabModel', () => {
  it('is both the worker’s YnabPort and the routes’ client surface', () => {
    const m = model();
    expect(assertYnabModelTypes(m)).toEqual({ port: m, client: m });
  });

  it('never shares the budget it was built from', async () => {
    const budget = demoBudget();
    const m = new YnabModel(budget);
    budget.accounts[0]!.name = 'changed';
    expect((await m.getAccounts('b')).accounts[0]?.name).toBe('Checking (OZ)');
  });

  it('cleared_balance sums the live cleared and reconciled rows', async () => {
    const m = model();
    const base = { account_id: checking, date: '2026-06-01' };
    m.seed({ ...base, id: 'b1', amount: -1000, cleared: 'cleared' });
    m.seed({ ...base, id: 'b2', amount: 5000, cleared: 'reconciled' });
    m.seed({ ...base, id: 'b3', amount: -300, cleared: 'uncleared' });
    m.seed({ ...base, id: 'b4', amount: -7000, cleared: 'cleared' });
    await m.deleteTransaction('b', 'b4');
    m.seed({
      id: 'b5',
      account_id: 'someone-else',
      date: '2026-06-01',
      amount: 9,
      cleared: 'cleared',
    });
    const account = (await m.getAccounts('b')).accounts.find((a) => a.id === checking);
    expect(account).toMatchObject({
      cleared_balance: 4000,
      uncleared_balance: -300,
      balance: 3700,
      last_reconciled_at: null,
    });
  });

  describe('updateTransactions (bulk cleared PATCH)', () => {
    const seedTwo = (m: YnabModel): void => {
      const base = { account_id: checking, date: '2026-06-01', amount: -1000 };
      m.seed({ ...base, id: 'u1', cleared: 'cleared' });
      m.seed({ ...base, id: 'u2', cleared: 'cleared' });
    };
    const clearedBalance = async (m: YnabModel): Promise<number | undefined> =>
      (await m.getAccounts('b')).accounts.find((a) => a.id === checking)?.cleared_balance;

    it('reconciles the rows and leaves cleared_balance unchanged', async () => {
      const m = model();
      seedTwo(m);
      const before = await clearedBalance(m);
      const res = await m.updateTransactions('b', [
        { id: 'u1', cleared: 'reconciled' },
        { id: 'u2', cleared: 'reconciled' },
      ]);
      expect(res.transactions?.map((t) => [t.id, t.cleared])).toEqual([
        ['u1', 'reconciled'],
        ['u2', 'reconciled'],
      ]);
      expect(m.byId('u1')?.cleared).toBe('reconciled');
      expect(m.byId('u2')?.cleared).toBe('reconciled');
      expect(await clearedBalance(m)).toBe(before);
    });

    it('is all-or-nothing: one unknown id changes nothing', async () => {
      const m = model();
      seedTwo(m);
      await expect(
        m.updateTransactions('b', [
          { id: 'u1', cleared: 'reconciled' },
          { id: 'nope', cleared: 'reconciled' },
        ])
      ).rejects.toThrow('YNAB API error (404)');
      expect(m.byId('u1')?.cleared).toBe('cleared');
    });

    it('treats a deleted id as unknown', async () => {
      const m = model();
      seedTwo(m);
      await m.deleteTransaction('b', 'u2');
      await expect(
        m.updateTransactions('b', [{ id: 'u2', cleared: 'reconciled' }])
      ).rejects.toThrow('YNAB API error (404)');
    });

    it('leaves an id from ignoreClearedUpdatesFor as it was and out of the answer', async () => {
      const m = model();
      seedTwo(m);
      m.ignoreClearedUpdatesFor(['u2']);
      const res = await m.updateTransactions('b', [
        { id: 'u1', cleared: 'reconciled' },
        { id: 'u2', cleared: 'reconciled' },
      ]);
      expect(res.transactions?.map((t) => t.id)).toEqual(['u1']);
      expect(res.transaction_ids).toEqual(['u1']);
      expect(m.byId('u2')?.cleared).toBe('cleared');
    });
  });

  it('seeds with defaults and reserves the import id', async () => {
    const m = model();
    const seeded = m.seed({
      id: 's1',
      account_id: checking,
      date: '2026-06-01',
      amount: -1000,
      import_id: 'imp-1',
    });
    expect(seeded).toMatchObject({ cleared: 'uncleared', approved: true, payee_name: null });
    expect(seeded.account_name).toBe('Checking (OZ)');
    expect(
      m.seed({ id: 's2', account_id: 'unknown', date: '2026-06-01', amount: 1 }).account_name
    ).toBe('unknown');
    const res = await m.createTransactions('b', [
      { account_id: checking, date: '2026-06-01', amount: -1000, import_id: 'imp-1' },
    ]);
    expect(res.duplicate_import_ids).toEqual(['imp-1']);
  });

  it('fails the next create once, as a lost answer after the write or a refusal before it', async () => {
    const m = model();
    const row = { account_id: checking, date: '2026-06-01', amount: -1000, import_id: 'imp-a' };

    m.failNextCreate('before-commit');
    await expect(m.createTransactions('b', [row])).rejects.toThrow(CREATE_TIMEOUT_MESSAGE);
    expect(m.created()).toEqual([]); // nothing applied

    m.failNextCreate('after-commit', new Error('socket hang up'));
    await expect(m.createTransactions('b', [{ ...row, import_id: 'imp-b' }])).rejects.toThrow(
      'socket hang up'
    );
    expect(m.created().map((t) => t.import_id)).toEqual(['imp-b']); // applied, answer lost

    // Disarmed after one call: the retry is answered, and YNAB already has imp-b.
    const retry = await m.createTransactions('b', [{ ...row, import_id: 'imp-b' }]);
    expect(retry.duplicate_import_ids).toEqual(['imp-b']);
  });

  it('records calls, created rows and the mutating ones', async () => {
    const m = model();
    await m.getAccounts('b');
    await m.getCategories('b');
    await m.getPayees('b');
    await m.getTransactions('b');
    await m.createTransactions('b', [
      { account_id: checking, date: '2026-06-01', amount: -1000, payee_name: 'New Shop' },
    ]);
    expect(m.created().map((t) => t.payee_name)).toEqual(['New Shop']);
    expect(m.byId('t1')?.payee_id).toBe(`p${demoBudget().payees.length + 1}`);
    expect(m.byId('missing')).toBeUndefined();
    expect(m.mutatingCalls()).toEqual(['createTransactions']);
  });

  it('resolves an existing payee by name and a transfer payee by id', async () => {
    const m = model();
    const res = await m.createTransactions('b', [
      { account_id: checking, date: '2026-06-01', amount: -1, payee_name: 'Harbor Pizza' },
      {
        account_id: checking,
        date: '2026-06-01',
        amount: -2,
        payee_id: transferPayeeIdOf('savings'),
      },
      {
        account_id: checking,
        date: '2026-06-01',
        amount: -3,
        payee_id: 'no-such-payee',
        payee_name: 'X',
      },
      { account_id: checking, date: '2026-06-01', amount: -4 },
    ]);
    const [a, b, c, d] = res.transaction_ids.map((id) => m.byId(id));
    expect(a?.payee_id).toBe('payee-2');
    expect(b?.transfer_account_id).toBe(DEMO_ACCOUNTS.find((x) => x.key === 'savings')!.id);
    expect(c).toMatchObject({
      payee_id: 'no-such-payee',
      payee_name: 'X',
      transfer_account_id: null,
    });
    expect(d).toMatchObject({ payee_id: null, payee_name: null });
  });

  it('refuses an unknown category, and names the Split pseudo-category', async () => {
    const m = model();
    expect(() =>
      m.createTransactions('b', [
        { account_id: checking, date: '2026-06-01', amount: -1, category_id: 'nope' },
      ])
    ).toThrow('YNAB API error (400): unknown category_id');
    const res = await m.createTransactions('b', [
      {
        account_id: checking,
        date: '2026-06-01',
        amount: -1,
        category_id: SPLIT_PSEUDO_CATEGORY_ID,
      },
    ]);
    expect(m.byId(res.transaction_ids[0]!)?.category_name).toBe('Split');
  });

  it('updates payee, memo, flags and category, and 404s an unknown or deleted row', async () => {
    const m = createDemoYnabModel('2026-06-15');
    const updated = await m.updateTransaction('b', 'pending-power', {
      payee_name: 'Electric Co.',
      payee_id: transferPayeeIdOf('cash'),
      memo: null,
      approved: false,
      cleared: 'cleared',
      category_id: 'cat-household',
    });
    expect(updated.transaction).toMatchObject({
      payee_name: 'Electric Co.',
      transfer_account_id: DEMO_ACCOUNTS.find((x) => x.key === 'cash')!.id,
      memo: null,
      approved: false,
      cleared: 'cleared',
      category_name: '🧴 Household',
    });
    const cleared = await m.updateTransaction('b', 'pending-power', { category_id: null });
    expect(cleared.transaction.category_name).toBeNull();
    const unknown = await m.updateTransaction('b', 'pending-power', { category_id: 'no-such' });
    expect(unknown.transaction.category_name).toBeNull();
    await expect(m.updateTransaction('b', 'missing', {})).rejects.toThrow('404');
    await m.deleteTransaction('b', 'pending-power');
    await expect(m.updateTransaction('b', 'pending-power', {})).rejects.toThrow('404');
    await expect(m.getTransactionById('b', 'pending-power')).rejects.toThrow('404');
    await expect(m.deleteTransaction('b', 'missing')).rejects.toThrow('404');
    expect((await m.getTransactions('b')).transactions.map((t) => t.id)).not.toContain(
      'pending-power'
    );
  });

  it('converts a row to a split, except a scheduled occurrence under the pessimistic option', async () => {
    const lines = [
      { amount: -200000, category_id: 'cat-household' },
      { amount: -110000, category_id: 'cat-groceries' },
    ];
    const m = createDemoYnabModel('2026-06-15');
    const converted = await m.updateTransaction('b', 'pending-power', { subtransactions: lines });
    expect(converted.transaction.category_id).toBe(SPLIT_PSEUDO_CATEGORY_ID);

    const pessimistic = model({ ignoreSplitOnCompositeIds: true });
    pessimistic.seed({
      id: 'sched-1_2026-06-01',
      account_id: checking,
      date: '2026-06-01',
      amount: -310000,
    });
    const ignored = await pessimistic.updateTransaction('b', 'sched-1_2026-06-01', {
      subtransactions: lines,
      date: '2026-06-02',
      memo: 'kept',
    });
    expect(ignored.transaction).toMatchObject({
      subtransactions: [],
      date: '2026-06-01',
      memo: 'kept',
    });
    const dated = await pessimistic.updateTransaction('b', 'sched-1_2026-06-01', {
      date: '2026-06-03',
    });
    expect(dated.transaction.date).toBe('2026-06-03');
  });

  it('merges an import into a scheduled row, keeping its id reserved', async () => {
    const m = model();
    const res = await m.createTransactions('b', [
      {
        account_id: checking,
        date: '2026-06-05',
        amount: -310000,
        import_id: 'imp-merge',
        category_id: 'cat-electricity',
      },
    ]);
    const createdId = res.transaction_ids[0]!;
    m.seed({ id: 'sched', account_id: checking, date: '2026-06-07', amount: -310000 });
    m.mergeIntoScheduled(createdId, 'sched');
    expect(m.byId(createdId)).toBeUndefined();
    expect(m.byId('sched')).toMatchObject({
      matched_transaction_id: createdId,
      cleared: 'cleared',
      category_id: 'cat-electricity',
      date: '2026-06-07',
    });
    expect(() => m.mergeIntoScheduled('nope', 'sched')).toThrow('unknown id');
    const again = await m.createTransactions('b', [
      { account_id: checking, date: '2026-06-05', amount: -310000, import_id: 'imp-merge' },
    ]);
    expect(again.duplicate_import_ids).toEqual(['imp-merge']);
  });
});
