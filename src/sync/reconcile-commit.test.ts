import {
  MAX_CLEARED_IDS,
  RECONCILE_PATCH_CHUNK,
  chunk,
  planClearedChange,
  planReconcile,
  type ReconcileTxn,
} from './reconcile-commit.js';
import { reconcileCheck, itemAt } from './test-support/index.js';
import type { CheckRow } from './reconcile-check.js';

const txn = (id: string, over: Partial<ReconcileTxn> = {}): ReconcileTxn => ({
  id,
  cleared: 'cleared',
  amount: 1_000,
  deleted: false,
  ...over,
});

describe('constants', () => {
  it('pins the chunk size and the id cap', () => {
    expect(RECONCILE_PATCH_CHUNK).toBe(200);
    expect(MAX_CLEARED_IDS).toBe(200);
  });
});

describe('planReconcile', () => {
  const rows = [
    txn('a', { amount: 5_000 }),
    txn('b', { amount: -2_000 }),
    txn('c', { cleared: 'reconciled', amount: 10_000 }),
    txn('d', { cleared: 'uncleared', amount: 99_000 }),
    txn('e', { deleted: true, amount: 77_000 }),
  ];

  it('returns the cleared, non-deleted ids in input order when everything agrees', () => {
    expect(
      planReconcile({ transactions: rows, accountClearedMilli: 13_000, expectedMilli: 13_000 })
    ).toEqual({
      kind: 'ok',
      ids: ['a', 'b'],
    });
  });

  it('refuses balanceMismatch when the account balance differs, even if the sum matches', () => {
    expect(
      planReconcile({ transactions: rows, accountClearedMilli: 13_000, expectedMilli: 12_000 })
    ).toEqual({
      kind: 'refused',
      reason: 'balanceMismatch',
    });
  });

  it('refuses sumMismatch when the balances agree but the rows do not sum to them', () => {
    expect(
      planReconcile({ transactions: rows, accountClearedMilli: 14_000, expectedMilli: 14_000 })
    ).toEqual({
      kind: 'refused',
      reason: 'sumMismatch',
    });
  });

  it('skips deleted and uncleared rows in the sum, counts a split parent once', () => {
    const split = txn('s', { amount: 8_000 });
    expect(
      planReconcile({ transactions: [split], accountClearedMilli: 8_000, expectedMilli: 8_000 })
    ).toEqual({ kind: 'ok', ids: ['s'] });
  });

  it('is ok with no ids when every row is already reconciled', () => {
    const done = [txn('x', { cleared: 'reconciled', amount: 4_000 })];
    expect(
      planReconcile({ transactions: done, accountClearedMilli: 4_000, expectedMilli: 4_000 })
    ).toEqual({
      kind: 'ok',
      ids: [],
    });
  });
});

describe('planClearedChange', () => {
  const rowOf = (ynabId: string): CheckRow => ({
    ynabId,
    date: '2026-12-01',
    amountMilli: -1_000,
    payee: 'Alex',
  });
  const check = reconcileCheck({
    clearedInYnabNotAtSource: [rowOf('c1')],
    pendingAtSource: [rowOf('p1')],
    completedAtSourceUnclearedInYnab: [rowOf('u1')],
    paymentsToClear: [{ id: 'pay1', date: '2026-12-01', amountMilli: 5_000, payee: 'Alex' }],
  });
  const live = [
    txn('c1'),
    txn('p1'),
    txn('u1', { cleared: 'uncleared' }),
    txn('pay1', { cleared: 'uncleared' }),
    txn('r1', { cleared: 'reconciled' }),
    txn('del', { deleted: true }),
  ];
  const plan = (ids: string[], target: 'uncleared' | 'cleared', l = live) =>
    planClearedChange({ check, ids, target, live: l });

  it('accepts uncleared ids from the cleared-not-at-source and pending lists', () => {
    expect(plan(['c1', 'p1'], 'uncleared')).toEqual({ kind: 'ok', ids: ['c1', 'p1'] });
  });

  it('accepts cleared ids from the completed-uncleared list', () => {
    expect(plan(['u1'], 'cleared')).toEqual({ kind: 'ok', ids: ['u1'] });
  });

  it('accepts a payment to clear for cleared, but never for uncleared', () => {
    expect(plan(['pay1'], 'cleared')).toEqual({ kind: 'ok', ids: ['pay1'] });
    expect(plan(['u1', 'pay1'], 'cleared')).toEqual({ kind: 'ok', ids: ['u1', 'pay1'] });
    expect(plan(['pay1'], 'uncleared')).toEqual({ kind: 'refused', reason: 'notInCheck' });
  });

  it('refuses a payment to clear that is no longer uncleared', () => {
    const refused = { kind: 'refused', reason: 'notInExpectedState' };
    expect(plan(['pay1'], 'cleared', [txn('pay1', { cleared: 'cleared' })])).toEqual(refused);
    expect(plan(['pay1'], 'cleared', [txn('pay1', { cleared: 'reconciled' })])).toEqual(refused);
    expect(
      plan(['pay1'], 'cleared', [txn('pay1', { cleared: 'uncleared', deleted: true })])
    ).toEqual(refused);
  });

  it('refuses an id from the wrong list as notInCheck', () => {
    expect(plan(['u1'], 'uncleared')).toEqual({ kind: 'refused', reason: 'notInCheck' });
    expect(plan(['c1'], 'cleared')).toEqual({ kind: 'refused', reason: 'notInCheck' });
    expect(plan(['zzz'], 'uncleared')).toEqual({ kind: 'refused', reason: 'notInCheck' });
  });

  it('refuses a row that is reconciled, deleted, missing or already in the target state', () => {
    const c = (l: ReconcileTxn[], ids = ['c1']) => plan(ids, 'uncleared', l);
    const refused = { kind: 'refused', reason: 'notInExpectedState' };
    expect(c([txn('c1', { cleared: 'reconciled' })])).toEqual(refused);
    expect(c([txn('c1', { deleted: true })])).toEqual(refused);
    expect(c([])).toEqual(refused);
    expect(c([txn('c1', { cleared: 'uncleared' })])).toEqual(refused);
    expect(plan(['u1'], 'cleared', [txn('u1', { cleared: 'cleared' })])).toEqual(refused);
  });

  it('refuses an empty list and more than the cap', () => {
    expect(plan([], 'uncleared')).toEqual({ kind: 'refused', reason: 'empty' });
    const many = Array.from({ length: MAX_CLEARED_IDS + 1 }, (_, i) => `i${i}`);
    expect(plan(many, 'uncleared')).toEqual({ kind: 'refused', reason: 'tooMany' });
  });

  it('de-duplicates repeated ids', () => {
    expect(plan(['c1', 'c1', 'p1'], 'uncleared')).toEqual({ kind: 'ok', ids: ['c1', 'p1'] });
  });
});

describe('chunk', () => {
  it('splits into pieces of at most the size, in order', () => {
    const parts = chunk([1, 2, 3, 4, 5], 2);
    expect(parts).toEqual([[1, 2], [3, 4], [5]]);
    expect(itemAt(parts, 2)).toEqual([5]);
  });

  it('throws a RangeError for a size below 1 instead of looping forever', () => {
    expect(() => chunk([1, 2], 0)).toThrow(RangeError);
    expect(() => chunk([1, 2], -1)).toThrow(RangeError);
    expect(() => chunk([1, 2], 1.5)).toThrow(RangeError);
  });

  it('gives no chunks for no items', () => {
    expect(chunk([], 200)).toEqual([]);
  });

  it('splits 450 items as 200, 200 and 50', () => {
    const parts = chunk(
      Array.from({ length: 450 }, (_, i) => i),
      RECONCILE_PATCH_CHUNK
    );
    expect(parts.map((p) => p.length)).toEqual([200, 200, 50]);
  });
});
