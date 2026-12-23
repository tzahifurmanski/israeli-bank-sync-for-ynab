// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { itemAt, providerBill, providerTx, reconcileCheck, ynabTx } from '@sync/test-support';
import { CHECKS_DIR, RECONCILED_DIR, writeReconcileRecord } from '@sync/reconcile-check-io';
import {
  buildReconcileCheck,
  syncedCheck,
  type ReconcileCheck,
  type ReconcileRecord,
} from '@sync/reconcile-check';
import { YNAB_FULL_HISTORY_SINCE } from '@sync/reconcile-commit';
import { addDaysYmd } from '@sync/calendar';
import { HISTORY_LOOKBACK_DAYS } from '@sync/match-criteria';
import { EMPTY_DECISION_LOOKUP } from '@sync/sync-decisions';
import type { YnabTransaction } from '@sync/types';
import type { SyncAccountMapping } from './accounts-config';

const mocks = vi.hoisted(() => ({ root: { dir: '' } }));
vi.mock('./project-root', () => ({ getProjectRoot: () => mocks.root.dir }));
vi.mock('./ynab', () => ({ getYnabClient: () => ({}) }));

import { buildReconcileView, type ReconcileViewDeps } from './reconcile-status';
import { logCapture } from './test-support/log-capture';

const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const mapping: SyncAccountMapping = {
  ynabAccountId: 'acct-1',
  ynabAccountName: 'Max - 7101',
  provider: 'max',
};
const record: ReconcileRecord = {
  schemaVersion: 1,
  ynabAccountId: 'acct-1',
  reconciledAt: '2026-12-19T11:30:00.000Z',
  clearedBalanceMilli: -5_000,
};

const view = (cleared = -5_000) =>
  buildReconcileView({
    loadAccounts: () => Promise.resolve({ ok: true, mappings: [mapping] }),
    getYnabAccounts: () => Promise.resolve([{ id: 'acct-1', cleared_balance: cleared }]),
    now: () => NOW,
  });

beforeEach(() => {
  mocks.root.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-status-'));
});
afterEach(() => {
  fs.rmSync(mocks.root.dir, { recursive: true, force: true });
});

function writeCheck(checkedAt: string): void {
  const dir = path.join(mocks.root.dir, ...CHECKS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'acct-1.json'),
    JSON.stringify(reconcileCheck({ ynabAccountId: 'acct-1', checkedAt }))
  );
}

describe('buildReconcileView with a reconcile record', () => {
  it('says reconciled, with the record time, while the record is newer than the check', async () => {
    writeCheck('2026-12-19T11:00:00.000Z');
    await writeReconcileRecord(record, path.join(mocks.root.dir, ...RECONCILED_DIR));

    const views = await view();

    expect(itemAt(views, 0)).toMatchObject({
      state: 'reconciled',
      differenceMilli: 0,
      reconciledAt: record.reconciledAt,
    });
  });

  it('says reconciled even when the check has gone stale', async () => {
    writeCheck('2026-12-18T01:00:00.000Z');
    await writeReconcileRecord(record, path.join(mocks.root.dir, ...RECONCILED_DIR));

    expect(itemAt(await view(), 0).state).toBe('reconciled');
  });

  it('falls back to the check when YNAB moved or a newer check exists, still naming the record time', async () => {
    writeCheck('2026-12-19T11:45:00.000Z');
    await writeReconcileRecord(record, path.join(mocks.root.dir, ...RECONCILED_DIR));

    expect(itemAt(await view(), 0)).toMatchObject({
      state: 'matches',
      reconciledAt: record.reconciledAt,
    });
    writeCheck('2026-12-19T11:00:00.000Z');
    expect(itemAt(await view(-4_000), 0).state).toBe('mismatch');
  });

  it('has reconciledAt null with no record', async () => {
    writeCheck('2026-12-19T11:00:00.000Z');

    expect(itemAt(await view(), 0)).toMatchObject({ state: 'matches', reconciledAt: null });
  });
});

describe('buildReconcileView matches the check rows again against YNAB now', () => {
  const bank = providerTx({ date: '2026-12-10', amount: -15.5, description: 'Bakery' });
  const imported = ynabTx({ id: 'y-new', date: '2026-12-10', amount: -15500, cleared: 'cleared' });
  const listed = (checkedAt = '2026-12-19T11:30:00.000Z') =>
    reconcileCheck({
      ynabAccountId: 'acct-1',
      provider: 'hapoalim',
      checkedAt,
      window: { start: '2026-12-01', end: '2026-12-19' },
      ynabClearedAtCheck: -5_000,
      atSourceNotInYnab: [{ date: '2026-12-10', amountMilli: -15500, payee: 'Bakery' }],
      source: { rows: [bank], directives: [{ kind: 'regular' }] },
    });

  const rematchView = (
    check: ReconcileCheck,
    rows: () => Promise<YnabTransaction[]>,
    cleared = -5_000
  ) => {
    const getAccountRows = vi.fn((_id: string, _since: string) => rows());
    const loadDecisions = vi.fn(() => Promise.resolve(EMPTY_DECISION_LOOKUP));
    const views = buildReconcileView({
      loadAccounts: () => Promise.resolve({ ok: true, mappings: [mapping] }),
      getYnabAccounts: () => Promise.resolve([{ id: 'acct-1', cleared_balance: cleared }]),
      readCheck: () => Promise.resolve(check),
      readRecord: () => Promise.resolve(null),
      getAccountRows,
      loadDecisions,
      now: () => NOW,
    });
    return { views, getAccountRows, loadDecisions };
  };

  it('drops a listed bank row that YNAB has gained since the check', async () => {
    const { views, getAccountRows } = rematchView(listed(), () => Promise.resolve([imported]));

    const check = itemAt(await views, 0).check;

    expect(check?.atSourceNotInYnab).toEqual([]);
    expect(getAccountRows).toHaveBeenCalledWith(
      'acct-1',
      addDaysYmd('2026-12-01', -HISTORY_LOOKBACK_DAYS)
    );
  });

  it('never sends the stored bank rows to the page', async () => {
    const { views } = rematchView(listed(), () => Promise.resolve([imported]));

    expect(itemAt(await views, 0).check).not.toHaveProperty('source');
  });

  it('reads no YNAB rows for a stale check, one with empty lists and an unmoved balance, or one stored without rows', async () => {
    const stale = rematchView(listed('2026-12-18T09:00:00.000Z'), () => Promise.resolve([]));
    await stale.views;
    const empty = rematchView({ ...listed(), atSourceNotInYnab: [] }, () => Promise.resolve([]));
    await empty.views;
    const { source: _drop, ...older } = listed();
    const noRows = rematchView(older, () => Promise.resolve([]));
    expect(itemAt(await noRows.views, 0).check?.atSourceNotInYnab).toHaveLength(1);

    expect(stale.getAccountRows).not.toHaveBeenCalled();
    expect(empty.getAccountRows).not.toHaveBeenCalled();
    expect(noRows.getAccountRows).not.toHaveBeenCalled();
  });

  it('matches again when the lists are empty but the cleared balance moved', async () => {
    const extra = ynabTx({ id: 'y-extra', date: '2026-12-12', amount: -1000, cleared: 'cleared' });
    const { views } = rematchView(
      { ...listed(), atSourceNotInYnab: [], source: { rows: [], directives: [] } },
      () => Promise.resolve([extra]),
      -6_000
    );

    expect(itemAt(await views, 0).check?.clearedInYnabNotAtSource.map((r) => r.ynabId)).toEqual([
      'y-extra',
    ]);
  });

  it('logs why the lists could not be matched again', async () => {
    const log = logCapture();
    await log.start();
    try {
      await rematchView(listed(), () => Promise.reject(new Error('timeout'))).views;
      expect(await log.records()).toMatchObject([
        {
          event: 'reconcile.lists_kept',
          accountId: 'acct-1',
          error: { code: 'RECONCILE_LISTS_KEPT', message: 'timeout' },
        },
      ]);
    } finally {
      await log.stop();
    }
  });

  it('keeps the stored lists when YNAB cannot be read', async () => {
    const { views } = rematchView(listed(), () => Promise.reject(new Error('timeout')));

    expect(itemAt(await views, 0).check?.atSourceNotInYnab).toHaveLength(1);
  });
});

describe('buildReconcileView for a bill account (decision 0163)', () => {
  const isracard: SyncAccountMapping = { ...mapping, provider: 'isracard' };
  const BILL = { billingDate: '2026-12-12', amountMilli: 1_200_000, upToMilli: -1_200_000 };
  const billCheck = (over: Partial<ReconcileCheck> = {}) =>
    reconcileCheck({
      ynabAccountId: 'acct-1',
      provider: 'isracard',
      basis: 'bill',
      providerBalanceMilli: null,
      checkedAt: '2026-12-19T11:30:00.000Z',
      bill: BILL,
      billCandidates: [{ ...BILL, pendingPaymentsMilli: 0 }],
      laterBillCleared: 3,
      paymentsNotCleared: 1,
      ynabClearedAtCheck: -9_000,
      ...over,
    });
  const billView = (check: ReconcileCheck | null, rec: ReconcileRecord | null, cleared = -5_000) =>
    buildReconcileView({
      loadAccounts: () => Promise.resolve({ ok: true, mappings: [isracard] }),
      getYnabAccounts: () => Promise.resolve([{ id: 'acct-1', cleared_balance: cleared }]),
      readCheck: () => Promise.resolve(check),
      readRecord: () => Promise.resolve(rec),
      now: () => NOW,
    });

  it('carries the bill, its candidates and the counts, and the state comes from the bill', async () => {
    const v = itemAt(await billView(billCheck(), null, -123), 0);
    expect(v).toMatchObject({
      state: 'matches',
      differenceMilli: 0,
      billingDate: '2026-12-12',
      bill: BILL,
      billCandidates: [{ ...BILL, pendingPaymentsMilli: 0 }],
      laterBillCleared: 3,
      laterBillReconciled: 0,
      reconcileCount: 0,
      paymentsNotCleared: 1,
    });
  });

  it('never sends the ids a reconcile would lock, only how many rows wait on a later bill', async () => {
    const check = billCheck({
      reconcileIds: [{ id: 'y-a', amountMilli: -1_200_000 }],
      laterBillReconciledIds: ['y-r1', 'y-r2'],
    });

    const v = itemAt(await billView(check, null), 0);

    expect(v.check).not.toHaveProperty('reconcileIds');
    expect(v.check).not.toHaveProperty('laterBillReconciledIds');
    expect(v.laterBillReconciled).toBe(2);
    expect(v.reconcileCount).toBe(1);
    expect(JSON.stringify(v)).not.toContain('y-r1');
    expect(JSON.stringify(v)).not.toContain('y-a');
  });

  it('counts the payments to clear in the difference and sends them to the page', async () => {
    const pay = { id: 'y-pay', date: '2026-12-01', amountMilli: 50_000, payee: 'Transfer : Bank' };
    const check = billCheck({
      bill: { ...BILL, upToMilli: -1_250_000 },
      paymentsToClear: [pay],
      reconcileIds: [{ id: 'y-a', amountMilli: -1_250_000 }],
    });

    const v = itemAt(await billView(check, null), 0);

    expect(v).toMatchObject({ state: 'matches', differenceMilli: 0 });
    expect(v.check?.paymentsToClear).toEqual([pay]);
    expect(v.check).not.toHaveProperty('reconcileIds');
    const off = itemAt(
      await billView(
        billCheck({ bill: { ...BILL, upToMilli: -1_260_000 }, paymentsToClear: [pay] }),
        null
      ),
      0
    );
    expect(off).toMatchObject({ state: 'mismatch', differenceMilli: -10_000 });
  });

  it('has no bill fields for a check without a bill', async () => {
    const v = itemAt(await billView(billCheck({ bill: null, billCandidates: [] }), null), 0);
    expect(v).toMatchObject({ state: 'noBalance', billingDate: null, bill: null });
  });

  it('names the bill of the record for a reconciled account', async () => {
    const rec = { ...record, billingDate: '2026-11-12' };
    const v = itemAt(await billView(null, rec, -777), 0);
    expect(v).toMatchObject({ state: 'reconciled', billingDate: '2026-11-12' });
  });

  it('is notChecked with no check and a record that names no bill, never the balance comparison', async () => {
    // The record's balance equals the live one: the old comparison would say reconciled.
    const v = itemAt(await billView(null, record, record.clearedBalanceMilli), 0);
    expect(v).toMatchObject({ state: 'notChecked', differenceMilli: null, billingDate: null });
  });

  describe('compared again with YNAB now', () => {
    // Card 7103, invented sums: a bill of ₪140 charged on 10 December for two purchases.
    const LAST = '2026-12-10';
    const bought = providerTx({
      identifier: 'a-7103',
      date: '2026-11-20',
      amount: -100,
      description: 'Card 7103 shop A',
      billingDate: LAST,
    });
    const late = providerTx({
      identifier: 'b-7103',
      date: '2026-12-01',
      amount: -40,
      description: 'Card 7103 shop B',
      billingDate: LAST,
    });
    const boughtRow = ynabTx({
      id: 'y-a',
      date: '2026-11-20',
      amount: -100_000,
      cleared: 'cleared',
    });
    const lateRow = ynabTx({ id: 'y-b', date: '2026-12-01', amount: -40_000, cleared: 'cleared' });
    const payment = ynabTx({
      id: 'y-pay',
      date: '2026-11-10',
      amount: 30_000,
      cleared: 'uncleared',
      transfer_account_id: 'acct-bank',
    });

    /** The check a check job stores when YNAB held `ynabRows`. */
    const checked = (
      ynabRows: YnabTransaction[],
      over: { checkedAt?: string; billShekel?: number } = {}
    ): ReconcileCheck =>
      buildReconcileCheck({
        ynabAccountId: 'acct-1',
        provider: 'isracard',
        now: Date.parse(over.checkedAt ?? '2026-12-19T11:30:00.000Z'),
        window: { start: '2026-11-01', end: '2026-12-19' },
        balance: { basis: 'bill', expectedClearedMilli: null, balanceDate: null },
        ynabClearedMilli: -100_000,
        providerRows: [bought, late],
        ynabRows,
        decisions: EMPTY_DECISION_LOOKUP,
        directives: new Map(),
        bills: [
          providerBill({ billingDate: LAST, shekel: over.billShekel ?? 140 }),
          providerBill({ billingDate: '2026-11-10', shekel: 30 }),
        ],
        today: '2026-12-19',
      });

    const cardView = (
      check: ReconcileCheck,
      rows: () => Promise<YnabTransaction[]>,
      cleared: number,
      rec: ReconcileRecord | null = null
    ) => {
      const getAccountRows = vi.fn((_id: string, _since: string) => rows());
      const loadDecisions = vi.fn(() => Promise.resolve(EMPTY_DECISION_LOOKUP));
      const views = buildReconcileView({
        loadAccounts: () => Promise.resolve({ ok: true, mappings: [isracard] }),
        getYnabAccounts: () => Promise.resolve([{ id: 'acct-1', cleared_balance: cleared }]),
        readCheck: () => Promise.resolve(check),
        readRecord: () => Promise.resolve(rec),
        getAccountRows,
        loadDecisions,
        now: () => NOW,
      });
      return { views, getAccountRows, loadDecisions };
    };

    it('compares a card again after an import, reading the whole history', async () => {
      const check = checked([boughtRow]);
      expect(check.atSourceNotInYnab).toHaveLength(1);
      const { views, getAccountRows } = cardView(
        check,
        () => Promise.resolve([boughtRow, lateRow]),
        -140_000
      );

      const v = itemAt(await views, 0);

      expect(v).toMatchObject({
        state: 'matches',
        differenceMilli: 0,
        billingDate: LAST,
        bill: { billingDate: LAST, amountMilli: 140_000, upToMilli: -140_000 },
        reconcileCount: 2,
      });
      expect(v.check).toMatchObject({ atSourceNotInYnab: [], providerBalanceMilli: -140_000 });
      expect(getAccountRows.mock.calls).toEqual([['acct-1', YNAB_FULL_HISTORY_SINCE]]);
    });

    it('never sends the bank rows, the bills or the ids of a card compared again', async () => {
      const { views } = cardView(
        checked([boughtRow]),
        () => Promise.resolve([boughtRow, lateRow]),
        -140_000
      );

      const v = itemAt(await views, 0);

      for (const key of ['source', 'reconcileIds', 'laterBillReconciledIds']) {
        expect(v.check).not.toHaveProperty(key);
      }
      expect(JSON.stringify(v)).not.toContain('y-b');
    });

    it('compares a card again when only its cleared balance moved', async () => {
      const check = checked([boughtRow, lateRow]);
      const { views, getAccountRows } = cardView(check, () => Promise.resolve([lateRow]), -40_000);

      expect(itemAt(await views, 0)).toMatchObject({ state: 'mismatch', differenceMilli: 100_000 });
      expect(getAccountRows).toHaveBeenCalledTimes(1);
    });

    it('compares a card again while a payment waits to be cleared, its lists empty', async () => {
      const check = checked([boughtRow, lateRow, payment], { billShekel: 110 });
      expect(check.paymentsToClear.map((p) => p.id)).toEqual(['y-pay']);
      expect(check.atSourceNotInYnab).toEqual([]);
      const { views } = cardView(
        check,
        () => Promise.resolve([boughtRow, lateRow, { ...payment, cleared: 'cleared' }]),
        check.ynabClearedAtCheck
      );

      const v = itemAt(await views, 0);

      expect(v).toMatchObject({ state: 'matches', reconcileCount: 3 });
      expect(v.check?.paymentsToClear).toEqual([]);
    });

    it('shows a payment that arrived uncleared since the check, though no list or balance moved', async () => {
      const check = checked([boughtRow, lateRow], { billShekel: 110 });
      expect(check).toMatchObject({ atSourceNotInYnab: [], paymentsToClear: [] });
      const { views, getAccountRows } = cardView(
        check,
        () => Promise.resolve([boughtRow, lateRow, payment]),
        check.ynabClearedAtCheck
      );

      const v = itemAt(await views, 0);

      expect(v).toMatchObject({ state: 'matches', reconcileCount: 2 });
      expect(v.check?.paymentsToClear.map((p) => p.id)).toEqual(['y-pay']);
      expect(getAccountRows.mock.calls).toEqual([['acct-1', YNAB_FULL_HISTORY_SINCE]]);
    });

    it('counts a reconciled row set back to cleared, though no list or balance moved', async () => {
      const check = checked([boughtRow, { ...lateRow, cleared: 'reconciled' }]);
      expect(check).toMatchObject({ atSourceNotInYnab: [], clearedInYnabNotAtSource: [] });
      expect(check.reconcileIds.map((r) => r.id)).toEqual(['y-a']);
      const { views } = cardView(
        check,
        () => Promise.resolve([boughtRow, lateRow]),
        check.ynabClearedAtCheck
      );

      expect(itemAt(await views, 0)).toMatchObject({ state: 'matches', reconcileCount: 2 });
    });

    it('reads nothing for a stale card check', async () => {
      const { views, getAccountRows } = cardView(
        checked([boughtRow], { checkedAt: '2026-12-18T09:00:00.000Z' }),
        () => Promise.resolve([boughtRow, lateRow]),
        -140_000
      );

      expect(itemAt(await views, 0).state).toBe('stale');
      expect(getAccountRows).not.toHaveBeenCalled();
    });

    it('keeps a card check stored without its bills as it was', async () => {
      // Its bill fields cannot be computed again, so its lists are not either.
      const { source, ...rest } = checked([boughtRow]);
      const {
        bills: _bills,
        offCycleDebits: _debits,
        ...rowsOnly
      } = source ?? {
        rows: [],
        directives: [],
      };
      const { views, getAccountRows, loadDecisions } = cardView(
        { ...rest, source: rowsOnly },
        () => Promise.resolve([boughtRow, lateRow]),
        -140_000
      );

      const v = itemAt(await views, 0);

      expect(v.check?.atSourceNotInYnab).toHaveLength(1);
      expect(v.liveClearedMilli).not.toBe(v.check?.ynabClearedAtCheck);
      expect(getAccountRows).not.toHaveBeenCalled();
      expect(loadDecisions).not.toHaveBeenCalled();
    });

    it('keeps the stored comparison of a card when YNAB cannot be read', async () => {
      const { views } = cardView(
        checked([boughtRow]),
        () => Promise.reject(new Error('timeout')),
        -140_000
      );

      const v = itemAt(await views, 0);

      expect(v).toMatchObject({ state: 'mismatch', reconcileCount: 1 });
      expect(v.check?.atSourceNotInYnab).toHaveLength(1);
    });

    describe('under a newer reconcile record of the December bill', () => {
      const reconciledRecord = (over: Partial<ReconcileRecord> = {}): ReconcileRecord => ({
        ...record,
        reconciledAt: '2026-12-19T11:45:00.000Z',
        clearedBalanceMilli: -140_000,
        billingDate: LAST,
        ...over,
      });
      const locked = (row: YnabTransaction): YnabTransaction => ({ ...row, cleared: 'reconciled' });

      it('is reconciled while the bill still adds up', async () => {
        const { views } = cardView(
          checked([boughtRow, lateRow]),
          () => Promise.resolve([locked(boughtRow), locked(lateRow)]),
          -140_000,
          reconciledRecord()
        );

        expect(itemAt(await views, 0)).toMatchObject({
          state: 'reconciled',
          differenceMilli: 0,
          billingDate: LAST,
          bill: { billingDate: LAST, upToMilli: -140_000 },
        });
      });

      it('shows the January bill once it matches after its payment is cleared', async () => {
        const january = '2027-01-10';
        const next = providerTx({
          identifier: 'c-7103',
          date: '2026-12-12',
          amount: -25,
          description: 'Card 7103 shop C',
          billingDate: january,
        });
        const nextRow = ynabTx({
          id: 'y-c',
          date: '2026-12-12',
          amount: -25_000,
          cleared: 'cleared',
        });
        const paid = ynabTx({
          id: 'y-paid',
          date: LAST,
          amount: 140_000,
          cleared: 'cleared',
          transfer_account_id: 'acct-bank',
        });
        const check = buildReconcileCheck({
          ynabAccountId: 'acct-1',
          provider: 'isracard',
          now: Date.parse('2026-12-19T11:30:00.000Z'),
          window: { start: '2026-11-01', end: '2026-12-19' },
          balance: { basis: 'bill', expectedClearedMilli: null, balanceDate: null },
          ynabClearedMilli: -165_000,
          providerRows: [bought, late, next],
          ynabRows: [boughtRow, lateRow, nextRow],
          decisions: EMPTY_DECISION_LOOKUP,
          directives: new Map(),
          bills: [
            providerBill({ billingDate: january, shekel: 25 }),
            providerBill({ billingDate: LAST, shekel: 140 }),
          ],
          today: '2026-12-19',
        });
        expect(check.bill?.billingDate).toBe(LAST);
        const { views } = cardView(
          check,
          () => Promise.resolve([locked(boughtRow), locked(lateRow), nextRow, paid]),
          -25_000,
          reconciledRecord()
        );

        expect(itemAt(await views, 0)).toMatchObject({
          state: 'matches',
          differenceMilli: 0,
          billingDate: january,
          bill: { billingDate: january },
          reconcileCount: 2,
        });
      });

      it('is a mismatch once a locked row was deleted', async () => {
        const { views } = cardView(
          checked([boughtRow, lateRow]),
          () => Promise.resolve([locked(boughtRow)]),
          -100_000,
          reconciledRecord()
        );

        expect(itemAt(await views, 0)).toMatchObject({
          state: 'mismatch',
          differenceMilli: 40_000,
          billingDate: LAST,
        });
      });

      it('stays reconciled when the check, stored before an import, has gone stale', async () => {
        const { views, getAccountRows } = cardView(
          checked([boughtRow], { checkedAt: '2026-12-18T09:00:00.000Z' }),
          () => Promise.resolve([locked(boughtRow), locked(lateRow)]),
          -140_000,
          reconciledRecord()
        );

        expect(itemAt(await views, 0)).toMatchObject({
          state: 'reconciled',
          differenceMilli: 0,
          billingDate: LAST,
        });
        expect(getAccountRows).not.toHaveBeenCalled();
      });

      it('stays reconciled when YNAB cannot be read, and when the check kept no bills', async () => {
        const stored = checked([boughtRow]);
        const failed = cardView(
          stored,
          () => Promise.reject(new Error('timeout')),
          -140_000,
          reconciledRecord()
        );
        expect(itemAt(await failed.views, 0)).toMatchObject({
          state: 'reconciled',
          billingDate: LAST,
        });
        expect(failed.getAccountRows).toHaveBeenCalledTimes(1);

        const { source: _source, ...withoutSource } = stored;
        const kept = cardView(
          withoutSource,
          () => Promise.resolve([locked(boughtRow), locked(lateRow)]),
          -140_000,
          reconciledRecord()
        );
        expect(itemAt(await kept.views, 0).state).toBe('reconciled');
      });
    });

    it('keeps config order', async () => {
      // The first account's rows arrive only once the second's have been asked for, so a view
      // that read one account after another would never finish.
      let secondAsked = (): void => undefined;
      const second = new Promise<void>((resolve) => {
        secondAsked = resolve;
      });
      const views = await buildReconcileView({
        loadAccounts: () =>
          Promise.resolve({
            ok: true,
            mappings: [isracard, { ...isracard, ynabAccountId: 'acct-2' }],
          }),
        getYnabAccounts: () =>
          Promise.resolve([
            { id: 'acct-2', cleared_balance: -140_000 },
            { id: 'acct-1', cleared_balance: -140_000 },
          ]),
        readCheck: (id) => Promise.resolve({ ...checked([boughtRow]), ynabAccountId: id }),
        readRecord: () => Promise.resolve(null),
        getAccountRows: async (id) => {
          if (id === 'acct-2') secondAsked();
          else await second;
          return id === 'acct-1' ? [boughtRow, lateRow] : [boughtRow];
        },
        loadDecisions: () => Promise.resolve(EMPTY_DECISION_LOOKUP),
        now: () => NOW,
      });

      expect(views.map((v) => [v.ynabAccountId, v.state])).toEqual([
        ['acct-1', 'matches'],
        ['acct-2', 'mismatch'],
      ]);
    });
  });

  it('keeps the old comparison for a provider that is not bill-basis', async () => {
    const v = itemAt(await view(), 0);
    expect(v).toMatchObject({ billingDate: null, bill: null, billCandidates: [] });
  });
});

describe('buildReconcileView for one account', () => {
  const amex = (id: string): SyncAccountMapping => ({
    ynabAccountId: id,
    ynabAccountName: `Amex ${id}`,
    provider: 'amex',
  });
  const deps = () => ({
    loadAccounts: () =>
      Promise.resolve({ ok: true as const, mappings: [amex('acct-1'), amex('acct-2')] }),
    getYnabAccounts: vi.fn(() =>
      Promise.resolve([
        { id: 'acct-1', cleared_balance: -5_000 },
        { id: 'acct-2', cleared_balance: -5_000 },
      ])
    ),
    readCheck: vi.fn((id: string) =>
      Promise.resolve(
        reconcileCheck({
          ynabAccountId: id,
          provider: 'amex',
          basis: 'bill',
          checkedAt: '2026-12-19T11:30:00.000Z',
          source: { rows: [], directives: [], bills: [], offCycleDebits: [] },
        })
      )
    ),
    readRecord: vi.fn((_id: string) => Promise.resolve(null)),
    getAccountRows: vi.fn((_id: string, _since: string) => Promise.resolve([])),
    loadDecisions: () => Promise.resolve(EMPTY_DECISION_LOOKUP),
    now: () => NOW,
  });

  it('reads no check, no record and no rows of another account', async () => {
    const d = deps();

    const views = await buildReconcileView(d, { accountId: 'acct-2' });

    expect(views.map((v) => v.ynabAccountId)).toEqual(['acct-2']);
    expect(d.getYnabAccounts).toHaveBeenCalledTimes(1);
    expect(d.readCheck.mock.calls).toEqual([['acct-2']]);
    expect(d.readRecord.mock.calls).toEqual([['acct-2']]);
    expect(d.getAccountRows.mock.calls).toEqual([['acct-2', YNAB_FULL_HISTORY_SINCE]]);
  });

  it('gives an empty list for an id no configured account has', async () => {
    const d = deps();

    expect(await buildReconcileView(d, { accountId: 'nope' })).toEqual([]);
    expect(d.readCheck).not.toHaveBeenCalled();
    expect(d.getAccountRows).not.toHaveBeenCalled();
  });
});

describe('buildReconcileView and a check a sync saved', () => {
  const CHECKED = '2026-12-19T11:30:00.000Z';
  const STALE = '2026-12-18T09:00:00.000Z';
  const BILL_DAY = '2026-12-10';
  const isracard: SyncAccountMapping = { ...mapping, provider: 'isracard' };
  const bankTx = providerTx({ date: '2026-12-10', amount: -15.5, description: 'Bakery 7101' });
  const bankRow = ynabTx({ id: 'y-1', date: '2026-12-10', amount: -15_500, cleared: 'cleared' });
  const cardTx = providerTx({
    identifier: 'a-7103',
    date: '2026-12-02',
    amount: -140,
    description: 'Card 7103 shop A',
    billingDate: BILL_DAY,
  });
  const cardRow = ynabTx({ id: 'y-a', date: '2026-12-02', amount: -140_000, cleared: 'cleared' });
  const locked = (row: YnabTransaction): YnabTransaction => ({ ...row, cleared: 'reconciled' });

  /** What a sync stores of a Max card: its balance of -₪15.50 and its one row, not compared. */
  const bankCheck = (checkedAt = CHECKED, balance: number | null = -15_500) =>
    syncedCheck({
      ynabAccountId: 'acct-1',
      provider: 'max',
      now: Date.parse(checkedAt),
      window: { start: '2026-12-01', end: '2026-12-19' },
      balance: { basis: 'creditUsed', expectedClearedMilli: balance, balanceDate: null },
      ynabClearedMilli: 0,
      providerRows: [bankTx],
      directives: [{ kind: 'regular' }],
    });
  /** What a sync stores of a card reconciled by its bill: a bill of ₪140 for one purchase. */
  const cardCheck = (checkedAt = CHECKED, start = '2026-11-01') =>
    syncedCheck({
      ynabAccountId: 'acct-1',
      provider: 'isracard',
      now: Date.parse(checkedAt),
      window: { start, end: '2026-12-19' },
      balance: { basis: 'bill', expectedClearedMilli: null, balanceDate: null },
      ynabClearedMilli: 0,
      providerRows: [cardTx],
      directives: [{ kind: 'regular' }],
      bills: [providerBill({ billingDate: BILL_DAY, shekel: 140 })],
      offCycleDebits: [],
    });
  const older = (over: Partial<ReconcileRecord> = {}): ReconcileRecord => ({
    ...record,
    reconciledAt: '2026-12-15T08:00:00.000Z',
    clearedBalanceMilli: -15_500,
    ...over,
  });
  const billRecord = (over: Partial<ReconcileRecord> = {}) =>
    older({ clearedBalanceMilli: -140_000, billingDate: BILL_DAY, ...over });
  /** A session of the account with `rows` new rows still to review. */
  const session = (rows: number) => ({
    id: 's-1',
    createdAt: CHECKED,
    provider: 'max',
    ynabAccountId: 'acct-1',
    ynabAccountName: mapping.ynabAccountName,
    status: 'pending_review' as const,
    stats: { totalFetched: 1, matched: 0, pendingMatches: 0, new: 1, skipped: 0 },
    waiting: { new: rows, pendingUpdates: 0 },
  });
  const unreadable = () => Promise.reject(new Error('timeout'));

  const syncView = (input: {
    sessions?: Awaited<ReturnType<ReconcileViewDeps['listSessions']>>;
    check: ReconcileCheck | null;
    cleared: number;
    rows?: () => Promise<YnabTransaction[]>;
    rec?: ReconcileRecord | null;
    waiting?: number;
    as?: SyncAccountMapping;
  }) => {
    const getAccountRows = vi.fn((_id: string, _since: string) =>
      (input.rows ?? (() => Promise.resolve([])))()
    );
    const listSessions = vi.fn<ReconcileViewDeps['listSessions']>(() =>
      Promise.resolve(input.sessions ?? [session(input.waiting ?? 0)])
    );
    const as = input.as ?? (input.check?.basis === 'bill' ? isracard : mapping);
    const one = buildReconcileView({
      loadAccounts: () => Promise.resolve({ ok: true, mappings: [as] }),
      getYnabAccounts: () => Promise.resolve([{ id: 'acct-1', cleared_balance: input.cleared }]),
      readCheck: () => Promise.resolve(input.check),
      readRecord: () => Promise.resolve(input.rec ?? null),
      getAccountRows,
      listSessions,
      loadDecisions: () => Promise.resolve(EMPTY_DECISION_LOOKUP),
      now: () => NOW,
    }).then((views) => itemAt(views, 0));
    return { one, getAccountRows, listSessions };
  };

  describe('compared again with YNAB', () => {
    it('compares a bank check whose lists are empty and whose balance did not move', async () => {
      const check = { ...bankCheck(), ynabClearedAtCheck: -15_500 };
      const extra = ynabTx({ id: 'y-2', date: '2026-12-12', amount: -1_000, cleared: 'cleared' });
      const { one, getAccountRows } = syncView({
        check,
        cleared: -15_500,
        rows: () => Promise.resolve([extra]),
      });

      const v = await one;

      expect(getAccountRows.mock.calls).toEqual([
        ['acct-1', addDaysYmd('2026-12-01', -HISTORY_LOOKBACK_DAYS)],
      ]);
      expect(v.check?.atSourceNotInYnab).toHaveLength(1);
      expect(v.check?.clearedInYnabNotAtSource.map((r) => r.ynabId)).toEqual(['y-2']);
      expect(v).not.toHaveProperty('listsNotCompared');
      expect(v).not.toHaveProperty('notCompared');
    });

    it('gives a card its bill from the one read', async () => {
      const { one, getAccountRows } = syncView({
        check: cardCheck(),
        cleared: 7,
        rows: () => Promise.resolve([cardRow]),
      });

      expect(await one).toMatchObject({
        state: 'matches',
        differenceMilli: 0,
        billingDate: BILL_DAY,
        reconcileCount: 1,
        check: { savedBy: 'sync', providerBalanceMilli: -140_000 },
      });
      expect(getAccountRows.mock.calls).toEqual([['acct-1', YNAB_FULL_HISTORY_SINCE]]);
    });

    it('never sends the bank rows or the ids', async () => {
      const { one } = syncView({
        check: cardCheck(),
        cleared: 7,
        rows: () => Promise.resolve([cardRow]),
      });

      const v = await one;

      for (const key of ['source', 'reconcileIds', 'laterBillReconciledIds']) {
        expect(v.check).not.toHaveProperty(key);
      }
      expect(JSON.stringify(v)).not.toContain('y-a');
    });

    it('stays reconciled under an older record when the sync found nothing new', async () => {
      const bank = syncView({
        check: bankCheck(),
        cleared: -15_500,
        rows: () => Promise.resolve([locked(bankRow)]),
        rec: older(),
      });
      const card = syncView({
        check: cardCheck(),
        cleared: 7,
        rows: () => Promise.resolve([locked(cardRow)]),
        rec: billRecord(),
      });

      expect(await bank.one).toMatchObject({ state: 'reconciled', differenceMilli: 0 });
      expect(await card.one).toMatchObject({ state: 'reconciled', billingDate: BILL_DAY });
    });

    it('matches while a row of the recorded bill is cleared, not locked', async () => {
      const { one } = syncView({
        check: cardCheck(),
        cleared: 7,
        rows: () => Promise.resolve([cardRow]),
        rec: billRecord(),
      });

      expect((await one).state).toBe('matches');
    });
  });

  describe('a later sync that saved no balance', () => {
    const own = (check: ReconcileCheck): ReconcileCheck => ({ ...check, sessionId: 's-1' });
    const later = { ...session(0), id: 's-2', createdAt: '2026-12-19T11:50:00.000Z' };
    const seen = (check: ReconcileCheck, sessions: (typeof later)[]) =>
      syncView({
        check,
        sessions,
        cleared: -20_000,
        rows: () => Promise.resolve([bankRow]),
      }).one;

    it('is said of a bank’s and a card’s check, and the session id is never sent', async () => {
      for (const check of [own(bankCheck()), own(cardCheck())]) {
        const v = await seen(check, [session(0), later]);
        expect(v).toMatchObject({ state: 'mismatch', laterSync: true });
        expect(v.check).not.toHaveProperty('sessionId');
        expect(JSON.stringify(v)).not.toContain('s-1');
      }
    });

    it('is said when the check’s own session file is gone', async () => {
      expect((await seen(own(bankCheck()), [later])).laterSync).toBe(true);
    });

    const { savedBy: _by, ...dedicated } = bankCheck();
    it.each([
      ['its own session is the newest', own(bankCheck()), [session(0)]],
      [
        'its own session was written after the check time',
        own(bankCheck()),
        [{ ...later, id: 's-1' }],
      ],
      ['no session is left', own(bankCheck()), []],
      [
        'only an older session is left',
        own(bankCheck()),
        [{ ...later, createdAt: '2026-12-19T11:00:00.000Z' }],
      ],
      ['the later session has no readable time', own(bankCheck()), [{ ...later, createdAt: 'z' }]],
      [
        'the later session is another account’s',
        own(bankCheck()),
        [{ ...later, ynabAccountId: 'b' }],
      ],
      ['the check names no session', bankCheck(), [session(0), later]],
      ['a check job made the check', dedicated, [session(0), later]],
    ])('is not said when %s', async (_name, check, sessions) => {
      expect(await seen(check, sessions)).not.toHaveProperty('laterSync');
    });
  });

  describe('while review rows wait', () => {
    it.each([
      ['a sync-saved bank check', bankCheck(), -15_500],
      ['a sync-saved card check', cardCheck(), 7],
      [
        'a check job’s own check',
        reconcileCheck({
          ynabAccountId: 'acct-1',
          checkedAt: CHECKED,
          atSourceNotInYnab: [{ date: '2026-12-10', amountMilli: -15_500, payee: 'Bakery 7101' }],
          source: { rows: [bankTx], directives: [{ kind: 'regular' }] },
        }),
        -5_000,
      ],
    ])('reads no rows while a review waits: %s', async (_name, check, cleared) => {
      const { one, getAccountRows, listSessions } = syncView({ check, cleared, waiting: 1 });

      expect(await one).toMatchObject({ state: 'waitingReview', differenceMilli: null });
      expect(getAccountRows).not.toHaveBeenCalled();
      expect(listSessions).toHaveBeenCalledTimes(1);
    });

    it('says the lists of the sync-saved check were not compared', async () => {
      const { one } = syncView({ check: bankCheck(), cleared: -15_500, waiting: 1 });
      const v = await one;
      expect(v.listsNotCompared).toBe(true);
      expect(v).not.toHaveProperty('notCompared');
    });

    it('says that rows wait whatever the state, and only then', async () => {
      const stale = syncView({ check: bankCheck(STALE), cleared: 0, waiting: 1 });
      const never = syncView({ check: null, cleared: 0, waiting: 1 });
      const waits = syncView({ check: bankCheck(), cleared: 0, waiting: 1 });
      const reconciled = syncView({
        check: bankCheck(),
        cleared: -15_500,
        rec: older(),
        waiting: 1,
      });
      const views = await Promise.all([stale.one, never.one, waits.one, reconciled.one]);
      expect(views.map((v) => [v.state, v.waitingRows])).toEqual([
        ['stale', true],
        ['notChecked', true],
        ['waitingReview', true],
        ['reconciled', true],
      ]);
      const none = await syncView({ check: bankCheck(STALE), cleared: 0 }).one;
      expect(none).not.toHaveProperty('waitingRows');
    });

    it('never judges a check without the session of the sync that wrote it', async () => {
      // The sync writes its session, then its check, right after the view's first read of either.
      let reads = 0;
      const finished = () => reads++ > 0;
      const before = { ...bankCheck('2026-12-19T09:00:00.000Z', 0), ynabClearedAtCheck: 0 };
      const views = await buildReconcileView({
        loadAccounts: () => Promise.resolve({ ok: true, mappings: [mapping] }),
        getYnabAccounts: () => Promise.resolve([{ id: 'acct-1', cleared_balance: 0 }]),
        readCheck: () => Promise.resolve(finished() ? bankCheck() : before),
        listSessions: () => Promise.resolve(finished() ? [session(1)] : []),
        readRecord: () => Promise.resolve(null),
        getAccountRows: () => Promise.resolve([]),
        loadDecisions: () => Promise.resolve(EMPTY_DECISION_LOOKUP),
        now: () => NOW,
      });
      expect(itemAt(views, 0)).toMatchObject({ state: 'waitingReview', differenceMilli: null });
    });

    it('never reads reconciled for a card by a record older than the sync', async () => {
      const { one } = syncView({
        check: cardCheck(),
        cleared: -140_000,
        rec: billRecord(),
        waiting: 1,
      });
      expect((await one).state).toBe('waitingReview');
    });

    it('is over once no row of the session waits', async () => {
      const { one } = syncView({
        check: bankCheck(),
        cleared: -15_500,
        rows: () => Promise.resolve([bankRow]),
        waiting: 0,
      });
      expect((await one).state).toBe('matches');
    });

    it('lists the sessions once for every account of a view', async () => {
      const listSessions = vi.fn(() => Promise.resolve([session(1)]));
      const views = await buildReconcileView({
        loadAccounts: () =>
          Promise.resolve({ ok: true, mappings: [mapping, { ...mapping, ynabAccountId: 'b' }] }),
        getYnabAccounts: () =>
          Promise.resolve([
            { id: 'acct-1', cleared_balance: -15_500 },
            { id: 'b', cleared_balance: -15_500 },
          ]),
        readCheck: (id) => Promise.resolve({ ...bankCheck(), ynabAccountId: id }),
        readRecord: () => Promise.resolve(null),
        getAccountRows: () => Promise.resolve([bankRow]),
        loadDecisions: () => Promise.resolve(EMPTY_DECISION_LOOKUP),
        listSessions,
        now: () => NOW,
      });
      expect(views.map((v) => v.state)).toEqual(['waitingReview', 'matches']);
      expect(listSessions).toHaveBeenCalledTimes(1);
    });
  });

  describe('when YNAB cannot be read', () => {
    const NOT_COMPARED = {
      state: 'notChecked',
      differenceMilli: null,
      check: null,
      notCompared: true,
      billingDate: null,
      bill: null,
      reconcileCount: 0,
    };

    it('a card YNAB cannot be read for is notChecked, not noBalance', async () => {
      const log = logCapture();
      await log.start();
      try {
        const { one } = syncView({ check: cardCheck(), cleared: 7, rows: unreadable });
        expect(await one).toMatchObject(NOT_COMPARED);
        expect(await log.records()).toMatchObject([
          {
            event: 'reconcile.lists_kept',
            accountId: 'acct-1',
            error: { code: 'RECONCILE_LISTS_KEPT', message: 'timeout' },
          },
        ]);
      } finally {
        await log.stop();
      }
    });

    it.each([
      ['equals the live one', -15_500],
      ['differs from the live one', -9_000],
    ])('a bank is not compared though its balance %s', async (_name, cleared) => {
      const { one } = syncView({ check: bankCheck(), cleared, rows: unreadable });
      expect(await one).toMatchObject(NOT_COMPARED);
    });

    it('a bank stays reconciled when the record, YNAB and the bank are all equal', async () => {
      const { one } = syncView({
        check: bankCheck(),
        cleared: -15_500,
        rows: unreadable,
        rec: older(),
      });
      const v = await one;
      expect(v).toMatchObject({ state: 'reconciled', differenceMilli: 0, listsNotCompared: true });
      expect(v.check?.providerBalanceMilli).toBe(-15_500);
      expect(v).not.toHaveProperty('notCompared');
    });

    it('says that the read failed for a check of either kind, and only then', async () => {
      const rec = billRecord({ reconciledAt: '2026-12-19T11:45:00.000Z' });
      const { savedBy: _by, ...dedicated } = cardCheck();
      for (const check of [cardCheck(), dedicated]) {
        const failed = await syncView({ check, cleared: 7, rows: unreadable, rec }).one;
        expect(failed).toMatchObject({ state: 'reconciled', readFailed: true });
        const read = () => Promise.resolve([locked(cardRow)]);
        const compared = await syncView({ check, cleared: 7, rows: read, rec }).one;
        expect(compared).not.toHaveProperty('readFailed');
      }
      // Never attempted: rows wait, or the check is stale.
      const waits = syncView({ check: cardCheck(), cleared: 7, rows: unreadable, rec, waiting: 1 });
      const stale = syncView({ check: cardCheck(STALE), cleared: 7, rows: unreadable, rec });
      for (const { one, getAccountRows } of [waits, stale]) {
        expect(await one).not.toHaveProperty('readFailed');
        expect(getAccountRows).not.toHaveBeenCalled();
      }
    });

    it.each([
      ['older', '2026-12-15T08:00:00.000Z'],
      ['newer', '2026-12-19T11:45:00.000Z'],
    ])(
      'an %s record never makes a bank reconciled when its check disagrees',
      async (_n, reconciledAt) => {
        const { one } = syncView({
          check: bankCheck(CHECKED, -99_000),
          cleared: -15_500,
          rows: unreadable,
          rec: older({ reconciledAt }),
        });
        expect(await one).toMatchObject(NOT_COMPARED);
      }
    );

    it('a card is reconciled only by a record newer than its check', async () => {
      const card = (reconciledAt: string) =>
        syncView({
          check: cardCheck(),
          cleared: 7,
          rows: unreadable,
          rec: billRecord({ reconciledAt }),
        }).one;

      expect(await card('2026-12-19T11:45:00.000Z')).toMatchObject({
        state: 'reconciled',
        billingDate: BILL_DAY,
      });
      expect(await card('2026-12-15T08:00:00.000Z')).toMatchObject(NOT_COMPARED);
    });

    it('a check job’s own check is shown as stored, as before', async () => {
      const check = reconcileCheck({
        ynabAccountId: 'acct-1',
        checkedAt: CHECKED,
        source: { rows: [bankTx], directives: [{ kind: 'regular' }] },
      });
      const { one } = syncView({ check, cleared: -4_000, rows: unreadable });
      const v = await one;
      expect(v.state).toBe('mismatch');
      for (const key of ['notCompared', 'listsNotCompared', 'shortWindow']) {
        expect(v).not.toHaveProperty(key);
      }
    });
  });

  describe('once stale', () => {
    it('is stale with its lists not compared, and nothing is read', async () => {
      for (const check of [bankCheck(STALE), cardCheck(STALE)]) {
        const { one, getAccountRows } = syncView({ check, cleared: -15_500 });
        const v = await one;
        expect(v).toMatchObject({ state: 'stale', listsNotCompared: true });
        expect(v).not.toHaveProperty('notCompared');
        expect(getAccountRows).not.toHaveBeenCalled();
      }
    });

    it('a bank stays reconciled by equal balances, a card does not', async () => {
      const bank = syncView({ check: bankCheck(STALE), cleared: -15_500, rec: older() });
      const card = syncView({ check: cardCheck(STALE), cleared: -140_000, rec: billRecord() });
      expect(await bank.one).toMatchObject({ state: 'reconciled', listsNotCompared: true });
      expect((await card.one).state).toBe('stale');
    });
  });

  it('says a card’s window is short when it starts after the previous month’s first day', async () => {
    const at = async (start: string) =>
      syncView({
        check: cardCheck(CHECKED, start),
        cleared: 7,
        rows: () => Promise.resolve([cardRow]),
      }).one;

    expect((await at('2026-11-02')).shortWindow).toBe(true);
    expect(await at('2026-11-01')).not.toHaveProperty('shortWindow');
    const bank = await syncView({
      check: bankCheck(),
      cleared: -15_500,
      rows: () => Promise.resolve([bankRow]),
    }).one;
    expect(bank).not.toHaveProperty('shortWindow');
  });
});
