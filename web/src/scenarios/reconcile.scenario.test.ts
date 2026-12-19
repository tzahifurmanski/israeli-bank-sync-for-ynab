// @vitest-environment node
/**
 * Scenario — reconcile: check → un-clear → re-check → reconcile (DECISIONS #156).
 *
 * The demo's shape on the scenario YNAB: one card with two cleared rows the bank also shows and
 * one extra cleared row it does not, so the first check says `mismatch`. A person marks the
 * listed row uncleared, the app checks again, the balance matches, and one Reconcile marks every
 * cleared row `reconciled`. A second click changes nothing. The check is built by
 * `buildReconcileCheck` from what the fake holds, as a worker's check job would build it.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { itemAt, providerTx } from '@sync/test-support';
import { buildReconcileCheck, type ReconcileCheck } from '@sync/reconcile-check';
import {
  CHECKS_DIR,
  RECONCILED_DIR,
  readReconcileCheck,
  readReconcileRecord,
  writeReconcileCheck,
} from '@sync/reconcile-check-io';
import { EMPTY_DECISION_LOOKUP } from '@sync/sync-decisions';
import { FakeYnab, makeBudget } from './harness/fake-ynab';
import { buildReconcileView, type ReconcileAccountView } from '@/lib/reconcile-status';
import { changeCleared, commitReconcile, type ReconcileServiceDeps } from '@/lib/reconcile-commit';

const ACCOUNT = 'aa000001-0000-4000-8000-000000000001';
const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const WINDOW = { start: '2026-12-01', end: '2026-12-19' };
const BANK_ROWS = [
  { id: 'bank-1', date: '2026-12-08', amount: -40_000, description: 'Corner Cafe' },
  { id: 'bank-2', date: '2026-12-10', amount: -60_000, description: 'Fuel Stop' },
];
const EXTRA = { id: 'extra-cleared', date: '2026-12-12', amount: -23_500, payee: 'Harbor Pizza' };

let root: string;
let fake: FakeYnab;
let clock: number;
let deps: ReconcileServiceDeps;

async function ynabRows(): Promise<
  Awaited<ReturnType<FakeYnab['getTransactions']>>['transactions']
> {
  return (await fake.getTransactions('b', { accountId: ACCOUNT })).transactions;
}

/** What a check job does: read the card's balance and rows, match the bank's rows, store it. */
async function runCheck(): Promise<ReconcileCheck> {
  const accounts = (await fake.getAccounts('b')).accounts;
  const check = buildReconcileCheck({
    ynabAccountId: ACCOUNT,
    provider: 'max',
    now: clock,
    window: WINDOW,
    balance: {
      basis: 'creditUsed',
      expectedClearedMilli: BANK_ROWS.reduce((sum, r) => sum + r.amount, 0),
      balanceDate: null,
    },
    ynabClearedMilli: itemAt(
      accounts.filter((a) => a.id === ACCOUNT),
      0
    ).cleared_balance,
    providerRows: BANK_ROWS.map((r) =>
      providerTx({
        date: r.date,
        amount: r.amount / 1000,
        description: r.description,
        identifier: r.id,
      })
    ),
    ynabRows: await ynabRows(),
    decisions: EMPTY_DECISION_LOOKUP,
    directives: new Map(),
  });
  await writeReconcileCheck(check, path.join(root, ...CHECKS_DIR));
  return check;
}

async function view(): Promise<ReconcileAccountView> {
  const views = await buildReconcileView({
    loadAccounts: () =>
      Promise.resolve({
        ok: true,
        mappings: [{ provider: 'max', ynabAccountId: ACCOUNT, ynabAccountName: 'Max - 7101 (A)' }],
      }),
    getYnabAccounts: async () => (await fake.getAccounts('b')).accounts,
    readCheck: (id) => readReconcileCheck(path.join(root, ...CHECKS_DIR), id),
    readRecord: (id) => readReconcileRecord(path.join(root, ...RECONCILED_DIR), id),
    now: () => clock,
  });
  return itemAt(views, 0);
}

const clearedOf = async (): Promise<Record<string, string>> =>
  Object.fromEntries((await ynabRows()).map((t) => [t.id, t.cleared]));

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'reconcile-scenario-'));
  fake = new FakeYnab(makeBudget());
  clock = NOW;
  const seeded = [
    ...BANK_ROWS.map((r) => ({ ...r, payee: r.description })),
    { ...EXTRA, description: EXTRA.payee },
  ];
  for (const r of seeded) {
    fake.seed({
      id: r.id,
      account_id: ACCOUNT,
      date: r.date,
      amount: r.amount,
      payee_name: r.payee,
      cleared: 'cleared',
    });
  }
  deps = {
    client: fake,
    budgetId: 'b',
    projectRoot: root,
    isConfiguredAccount: (id) => Promise.resolve(id === ACCOUNT),
    runningJobKind: () => null,
    hasWaitingRows: () => Promise.resolve(false),
    now: () => clock,
  };
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('scenario: check → un-clear → re-check → reconcile', () => {
  it('walks the demo flow to a reconciled account, and a second click changes nothing', async () => {
    // 1. The first check: the extra cleared row makes the card off by its amount.
    const first = await runCheck();
    const off = await view();
    expect(off.state).toBe('mismatch');
    expect(off.differenceMilli).toBe(EXTRA.amount);
    expect(first.clearedInYnabNotAtSource.map((r) => r.ynabId)).toEqual([EXTRA.id]);

    // 2. A person marks the listed row uncleared.
    expect(
      await changeCleared(
        ACCOUNT,
        { transactionIds: [EXTRA.id], cleared: 'uncleared', checkedAt: first.checkedAt },
        deps
      )
    ).toEqual({ changed: 1 });
    expect((await clearedOf())[EXTRA.id]).toBe('uncleared');

    // 3. The re-check, a minute later: a new check with a later time.
    clock += 60_000;
    const second = await runCheck();
    expect(second.checkedAt > first.checkedAt).toBe(true);

    // 4. It matches, and the extra row is no longer listed.
    const matching = await view();
    expect(matching.state).toBe('matches');
    expect(second.clearedInYnabNotAtSource).toEqual([]);

    // 5. Reconcile, with the new check's time.
    const result = await commitReconcile(
      ACCOUNT,
      { expectedClearedBalance: matching.liveClearedMilli, checkedAt: second.checkedAt },
      deps
    );
    expect(result.reconciled).toBe(BANK_ROWS.length);

    // 6. Every row that was cleared is reconciled; the un-cleared one stays as it was.
    expect(await clearedOf()).toEqual({
      'bank-1': 'reconciled',
      'bank-2': 'reconciled',
      [EXTRA.id]: 'uncleared',
    });
    const done = await view();
    expect(done.state).toBe('reconciled');
    expect(done.reconciledAt).toBe(result.reconciledAt);

    // 7. A second click finds nothing to reconcile.
    const again = await commitReconcile(
      ACCOUNT,
      { expectedClearedBalance: matching.liveClearedMilli, checkedAt: second.checkedAt },
      deps
    );
    expect(again.reconciled).toBe(0);
  });
});
