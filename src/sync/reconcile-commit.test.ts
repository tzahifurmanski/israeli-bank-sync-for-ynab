import {
  MAX_CLEARED_IDS,
  RECONCILE_PATCH_CHUNK,
  chunk,
  planClearedChange,
  planBillReconcile,
  planReconcile,
  type ReconcileTxn,
} from './reconcile-commit.js';
import { itemAt, providerBill, providerTx, reconcileCheck, ynabTx } from './test-support/index.js';
import { buildReconcileCheck, reconcileState, type CheckRow } from './reconcile-check.js';
import { EMPTY_DECISION_LOOKUP } from './sync-decisions.js';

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

describe('planBillReconcile', () => {
  const pay = (id: string, amountMilli: number) => ({
    id,
    date: '2026-12-01',
    amountMilli,
    payee: 'Card payment',
  });
  const plan = (
    transactions: ReconcileTxn[],
    over: {
      reconcileIds?: { id: string; amountMilli: number }[];
      laterBillReconciledIds?: string[];
      providerBalanceMilli?: number | null;
      paymentsToClear?: ReturnType<typeof pay>[];
    } = {}
  ) =>
    planBillReconcile({
      transactions,
      check: {
        reconcileIds: [],
        laterBillReconciledIds: [],
        providerBalanceMilli: 0,
        paymentsToClear: [],
        ...over,
      },
    });
  const bill = [txn('b1', { amount: -3_000 }), txn('b2', { amount: -1_000 })];
  const billIds = [
    { id: 'b1', amountMilli: -3_000 },
    { id: 'b2', amountMilli: -1_000 },
  ];

  it('is ok when reconciled plus the bill equals the balance, ids in reconcileIds order', () => {
    const rows = [txn('r1', { cleared: 'reconciled', amount: 10_000 }), ...bill];
    expect(plan(rows, { reconcileIds: billIds, providerBalanceMilli: 6_000 })).toEqual({
      kind: 'ok',
      ids: ['b1', 'b2'],
    });
  });

  it('never lists a cleared row outside reconcileIds (a later bill)', () => {
    const rows = [
      txn('r1', { cleared: 'reconciled', amount: 10_000 }),
      ...bill,
      txn('later', { amount: -500 }),
    ];
    expect(plan(rows, { reconcileIds: billIds, providerBalanceMilli: 6_000 })).toEqual({
      kind: 'ok',
      ids: ['b1', 'b2'],
    });
  });

  it('is ok with no ids when the reconciled sum already matches', () => {
    const rows = [txn('r1', { cleared: 'reconciled', amount: 7_000 })];
    expect(plan(rows, { providerBalanceMilli: 7_000 })).toEqual({ kind: 'ok', ids: [] });
  });

  it('leaves out the later-bill reconciled rows', () => {
    const rows = [
      txn('r1', { cleared: 'reconciled', amount: 10_000 }),
      txn('r2', { cleared: 'reconciled', amount: -4_000 }),
    ];
    expect(plan(rows, { laterBillReconciledIds: ['r2'], providerBalanceMilli: 10_000 })).toEqual({
      kind: 'ok',
      ids: [],
    });
    expect(plan(rows, { providerBalanceMilli: 10_000 })).toEqual({
      kind: 'refused',
      reason: 'sumMismatch',
    });
  });

  it('counts a split parent once, at its own amount', () => {
    const rows = [
      txn('split', { cleared: 'reconciled', amount: 10_000 }),
      txn('b1', { amount: -4_000 }),
    ];
    const one = [{ id: 'b1', amountMilli: -4_000 }];
    expect(plan(rows, { reconcileIds: one, providerBalanceMilli: 6_000 }).kind).toBe('ok');
    expect(plan(rows, { reconcileIds: one, providerBalanceMilli: 16_000 })).toEqual({
      kind: 'refused',
      reason: 'sumMismatch',
    });
  });

  describe('rows an earlier commit already reconciled', () => {
    const done = (id: string, amount: number) => txn(id, { cleared: 'reconciled', amount });
    it('is ok with no ids when every stored row is already reconciled', () => {
      const rows = [done('r1', 10_000), done('b1', -3_000), done('b2', -1_000)];
      expect(plan(rows, { reconcileIds: billIds, providerBalanceMilli: 6_000 })).toEqual({
        kind: 'ok',
        ids: [],
      });
    });
    it('lists only the cleared rows, in stored order, and counts each row once', () => {
      const ids = [...billIds, { id: 'b3', amountMilli: -500 }];
      const rows = [
        done('r1', 10_000),
        txn('b3', { amount: -500 }),
        done('b2', -1_000),
        txn('b1', { amount: -3_000 }),
      ];
      expect(plan(rows, { reconcileIds: ids, providerBalanceMilli: 5_500 })).toEqual({
        kind: 'ok',
        ids: ['b1', 'b3'],
      });
      // The reconciled rows are counted through the reconciled sum, never again as ids.
      expect(plan(rows, { reconcileIds: ids, providerBalanceMilli: 4_500 })).toEqual({
        kind: 'refused',
        reason: 'sumMismatch',
      });
    });
    it('refuses a stored row reconciled at a different amount', () => {
      const rows = [done('r1', 10_000), done('b1', -2_000), done('b2', -1_000)];
      expect(plan(rows, { reconcileIds: billIds, providerBalanceMilli: 6_000 })).toEqual({
        kind: 'refused',
        reason: 'billRowsChanged',
      });
    });
  });

  describe('billRowsChanged', () => {
    const base = [txn('r1', { cleared: 'reconciled', amount: 10_000 })];
    const refuse = (rows: ReconcileTxn[]) =>
      plan([...base, ...rows], { reconcileIds: billIds, providerBalanceMilli: 6_000 });
    it('refuses a missing bill row', () => {
      expect(refuse([txn('b1', { amount: -3_000 })])).toEqual({
        kind: 'refused',
        reason: 'billRowsChanged',
      });
    });
    it('refuses a deleted bill row', () => {
      expect(
        refuse([txn('b1', { amount: -3_000, deleted: true }), bill[1] as ReconcileTxn])
      ).toEqual({
        kind: 'refused',
        reason: 'billRowsChanged',
      });
    });
    it('refuses a bill row no longer cleared', () => {
      expect(
        refuse([txn('b1', { amount: -3_000, cleared: 'uncleared' }), bill[1] as ReconcileTxn])
      ).toEqual({ kind: 'refused', reason: 'billRowsChanged' });
    });
    it('refuses a bill row reconciled at a different amount', () => {
      expect(
        refuse([txn('b1', { amount: -2_500, cleared: 'reconciled' }), bill[1] as ReconcileTxn])
      ).toEqual({ kind: 'refused', reason: 'billRowsChanged' });
    });
    it('refuses a bill row of a different amount', () => {
      expect(refuse([txn('b1', { amount: -2_500 }), bill[1] as ReconcileTxn])).toEqual({
        kind: 'refused',
        reason: 'billRowsChanged',
      });
    });
    it('comes before the sum check', () => {
      expect(plan([], { reconcileIds: billIds, providerBalanceMilli: 123 })).toEqual({
        kind: 'refused',
        reason: 'billRowsChanged',
      });
    });
  });

  describe('sumMismatch', () => {
    it('refuses a balance that differs from the sum', () => {
      const rows = [txn('r1', { cleared: 'reconciled', amount: 10_000 }), ...bill];
      expect(plan(rows, { reconcileIds: billIds, providerBalanceMilli: 6_001 })).toEqual({
        kind: 'refused',
        reason: 'sumMismatch',
      });
    });
    it('refuses an unmatched chosen bill', () => {
      // The chosen bill rows are intact, but the reconciled rows plus them miss the bill's total.
      const rows = [txn('r1', { cleared: 'reconciled', amount: 10_000 }), ...bill];
      expect(plan(rows, { reconcileIds: billIds, providerBalanceMilli: 10_000 - 9_000 })).toEqual({
        kind: 'refused',
        reason: 'sumMismatch',
      });
    });
    it('refuses a null balance, even when the sum is zero', () => {
      expect(plan([], { providerBalanceMilli: null })).toEqual({
        kind: 'refused',
        reason: 'sumMismatch',
      });
    });
    it('ignores a deleted reconciled row in the sum', () => {
      const rows = [
        txn('r1', { cleared: 'reconciled', amount: 5_000 }),
        txn('r2', { cleared: 'reconciled', amount: 9_000, deleted: true }),
      ];
      expect(plan(rows, { providerBalanceMilli: 5_000 }).kind).toBe('ok');
    });
  });

  describe('paymentsToClear', () => {
    const reconciled = txn('r1', { cleared: 'reconciled', amount: 10_000 });
    const payRow = (over: Partial<ReconcileTxn> = {}) => txn('p1', { amount: 2_000, ...over });
    const run = (rows: ReconcileTxn[], balance = 8_000) =>
      plan([reconciled, ...bill, ...rows], {
        reconcileIds: billIds,
        paymentsToClear: [pay('p1', 2_000)],
        providerBalanceMilli: balance,
      });
    it('counts a cleared payment in the sum and lists its id after the bill ids', () => {
      expect(run([payRow()])).toEqual({ kind: 'ok', ids: ['b1', 'b2', 'p1'] });
    });
    it('refuses a missing payment as billRowsChanged', () => {
      expect(run([])).toEqual({ kind: 'refused', reason: 'billRowsChanged' });
    });
    it('refuses a deleted payment as billRowsChanged', () => {
      expect(run([payRow({ deleted: true })])).toEqual({
        kind: 'refused',
        reason: 'billRowsChanged',
      });
    });
    it('refuses a payment of a different amount as billRowsChanged', () => {
      expect(run([payRow({ amount: 2_100 })])).toEqual({
        kind: 'refused',
        reason: 'billRowsChanged',
      });
    });
    it('counts a payment already reconciled at its stored amount once, and leaves it out of the ids', () => {
      expect(run([payRow({ cleared: 'reconciled' })])).toEqual({ kind: 'ok', ids: ['b1', 'b2'] });
    });
    it('refuses a payment reconciled at a different amount as billRowsChanged', () => {
      expect(run([payRow({ cleared: 'reconciled', amount: 2_100 })], 10_000)).toEqual({
        kind: 'refused',
        reason: 'billRowsChanged',
      });
    });
    it('refuses a payment still uncleared as paymentNotCleared', () => {
      expect(run([payRow({ cleared: 'uncleared' })])).toEqual({
        kind: 'refused',
        reason: 'paymentNotCleared',
      });
    });
    it('checks billRowsChanged before paymentNotCleared, and both before the sum', () => {
      const changedBill = [reconciled, txn('b1', { amount: -9 }), bill[1] as ReconcileTxn];
      expect(
        plan([...changedBill, payRow({ cleared: 'uncleared' })], {
          reconcileIds: billIds,
          paymentsToClear: [pay('p1', 2_000)],
          providerBalanceMilli: 1,
        })
      ).toEqual({ kind: 'refused', reason: 'billRowsChanged' });
      expect(run([payRow({ cleared: 'uncleared' })], 1)).toEqual({
        kind: 'refused',
        reason: 'paymentNotCleared',
      });
    });
    it('refuses a sum that leaves out the payment', () => {
      expect(run([payRow()], 6_000)).toEqual({ kind: 'refused', reason: 'sumMismatch' });
    });
    it('lists an id that is in both lists once', () => {
      const rows = [reconciled, txn('b1', { amount: -3_000 })];
      expect(
        plan(rows, {
          reconcileIds: [{ id: 'b1', amountMilli: -3_000 }],
          paymentsToClear: [pay('b1', -3_000)],
          providerBalanceMilli: 7_000,
        })
      ).toEqual({ kind: 'ok', ids: ['b1'] });
    });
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

describe('a bill check and its commit gate agree (the seam)', () => {
  // Card 7103, invented sums. Today is 21 December 2026; the bill of 10 December is ₪72.
  const NOW = Date.parse('2026-12-21T10:00:00.000Z');
  const LAST = '2026-12-10';
  const UP = '2027-01-10';
  const TRANSFER = { payee_name: 'Transfer : Bank', transfer_account_id: 'acct-bank' };

  // Rule 1: a reconciled row no fetched row claims.
  const reconciled = ynabTx({
    id: 'y-rec',
    date: '2026-10-20',
    amount: -30_000,
    cleared: 'reconciled',
  });
  // Rule 1's exception: a reconciled row on the bill after.
  const laterReconciled = ynabTx({
    id: 'y-later-rec',
    date: '2026-12-12',
    amount: -15_000,
    cleared: 'reconciled',
  });
  // Rule 2: cleared rows matched to fetched rows billed on or before the bill.
  const bought = ynabTx({ id: 'y-a', date: '2026-11-20', amount: -100_000, cleared: 'cleared' });
  const earlier = ynabTx({ id: 'y-p', date: '2026-11-05', amount: -20_000, cleared: 'cleared' });
  // Rule 3: a cleared payment near the earlier billing date of 10 November, and the uncleared one.
  const paid = ynabTx({
    id: 'y-paid',
    date: '2026-11-11',
    amount: 60_000,
    cleared: 'cleared',
    ...TRANSFER,
  });
  const payment = ynabTx({
    id: 'y-pay',
    date: '2026-11-09',
    amount: 25_000,
    cleared: 'uncleared',
    ...TRANSFER,
  });
  // Rule 4: a cleared row from before the window.
  const old = ynabTx({ id: 'y-old', date: '2026-09-15', amount: -7_000, cleared: 'cleared' });
  // A cleared row on the bill after stays cleared.
  const laterCleared = ynabTx({
    id: 'y-c',
    date: '2026-12-10',
    amount: -40_000,
    cleared: 'cleared',
  });

  const fetched = [
    providerTx({ identifier: 'a-7103', date: '2026-11-20', amount: -100, billingDate: LAST }),
    providerTx({
      identifier: 'p-7103',
      date: '2026-11-05',
      amount: -20,
      billingDate: '2026-11-10',
    }),
    providerTx({ identifier: 'c-7103', date: '2026-12-10', amount: -40, billingDate: UP }),
    providerTx({ identifier: 'l-7103', date: '2026-12-12', amount: -15, billingDate: UP }),
  ];
  const ynabRows = [reconciled, laterReconciled, bought, earlier, paid, payment, old, laterCleared];

  const toTxn = (rows: typeof ynabRows): ReconcileTxn[] =>
    rows.map((t) => ({
      id: t.id,
      cleared: t.cleared ?? 'uncleared',
      amount: t.amount,
      deleted: false,
    }));

  it('matches as checked, and commits exactly the rows still cleared plus the cleared payment', () => {
    const check = buildReconcileCheck({
      ynabAccountId: 'acct-1',
      provider: 'isracard',
      now: NOW,
      window: { start: '2026-11-01', end: '2026-12-21' },
      balance: { basis: 'bill', expectedClearedMilli: null, balanceDate: null },
      ynabClearedMilli: -99_000,
      providerRows: fetched,
      ynabRows,
      decisions: EMPTY_DECISION_LOOKUP,
      directives: new Map(),
      bills: [
        providerBill({ billingDate: LAST, shekel: 72 }),
        providerBill({ billingDate: UP, shekel: 40 }),
      ],
      offCycleDebits: [],
      today: '2026-12-21',
    });

    // The check: the bill of the 10th, with the one uncleared payment it waits for.
    expect(check.bill).toEqual({ billingDate: LAST, amountMilli: 72_000, upToMilli: -97_000 });
    expect(check.paymentsToClear.map((p) => p.id)).toEqual(['y-pay']);
    expect(check.laterBillReconciledIds).toEqual(['y-later-rec']);
    expect(check.laterBillCleared).toBe(1);
    expect(check.reconcileIds.map((r) => r.id).sort()).toEqual(['y-a', 'y-old', 'y-p', 'y-paid']);
    expect(
      reconcileState({ check, record: null, liveClearedMilli: 0, now: NOW, comparedAgain: false })
        .state
    ).toBe('matches');

    // A person marks the payment cleared; the same live rows now pass the gate.
    const live = ynabRows.map((t) =>
      t.id === 'y-pay' ? { ...t, cleared: 'cleared' as const } : t
    );
    const plan = planBillReconcile({ transactions: toTxn(live), check });
    const stillCleared = check.reconcileIds
      .map((r) => r.id)
      .filter((id) => live.find((t) => t.id === id)?.cleared === 'cleared');
    expect(plan).toEqual({ kind: 'ok', ids: [...stillCleared, 'y-pay'] });
    expect(stillCleared).toHaveLength(4);
  });
});
