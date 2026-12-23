// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { itemAt, providerTx, reconcileCheck, ynabTx } from '@sync/test-support';
import { CHECKS_DIR, RECONCILED_DIR, writeReconcileRecord } from '@sync/reconcile-check-io';
import type { ReconcileCheck, ReconcileRecord } from '@sync/reconcile-check';
import { addDaysYmd } from '@sync/calendar';
import { HISTORY_LOOKBACK_DAYS } from '@sync/match-criteria';
import { EMPTY_DECISION_LOOKUP } from '@sync/sync-decisions';
import type { YnabTransaction } from '@sync/types';
import type { SyncAccountMapping } from './accounts-config';

const mocks = vi.hoisted(() => ({ root: { dir: '' } }));
vi.mock('./project-root', () => ({ getProjectRoot: () => mocks.root.dir }));
vi.mock('./ynab', () => ({ getYnabClient: () => ({}) }));

import { buildReconcileView } from './reconcile-status';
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

  it('never matches a bill check again: its stored lists stand and no YNAB row is read', async () => {
    // A bill check keeps the last charged bill's rows, some from before its window; YNAB's rows
    // read from the window start would not hold them, so matching again would list them as
    // missing from YNAB.
    const earlier = providerTx({ date: '2026-11-05', amount: -42, description: 'Card 7103 shop' });
    const check = billCheck({
      window: { start: '2026-12-01', end: '2026-12-19' },
      atSourceNotInYnab: [],
      source: { rows: [earlier], directives: [{ kind: 'regular' }] },
    });
    const getAccountRows = vi.fn((_id: string, _since: string) => Promise.resolve([]));
    const loadDecisions = vi.fn(() => Promise.resolve(EMPTY_DECISION_LOOKUP));

    const v = itemAt(
      await buildReconcileView({
        loadAccounts: () => Promise.resolve({ ok: true, mappings: [isracard] }),
        // The cleared balance moved since the check (−9 at the check).
        getYnabAccounts: () => Promise.resolve([{ id: 'acct-1', cleared_balance: -5_000 }]),
        readCheck: () => Promise.resolve(check),
        readRecord: () => Promise.resolve(null),
        getAccountRows,
        loadDecisions,
        now: () => NOW,
      }),
      0
    );

    expect(v.check?.atSourceNotInYnab).toEqual([]);
    expect(v.liveClearedMilli).not.toBe(v.check?.ynabClearedAtCheck);
    expect(getAccountRows).not.toHaveBeenCalled();
    expect(loadDecisions).not.toHaveBeenCalled();
  });

  it('keeps the old comparison for a provider that is not bill-basis', async () => {
    const v = itemAt(await view(), 0);
    expect(v).toMatchObject({ billingDate: null, bill: null, billCandidates: [] });
  });
});
