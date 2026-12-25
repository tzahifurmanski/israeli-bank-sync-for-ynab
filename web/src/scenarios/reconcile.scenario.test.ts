// @vitest-environment node
/**
 * Scenario — reconcile: check → un-clear → re-check → reconcile (DECISIONS #157).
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
import { israelYmd } from '@sync/calendar';
import { demoCredentialBundle } from '@sync/demo-mode';
import type { JobSpec } from '@sync/sync-events';
import { mapYnabTransactions } from '@sync/ynab-map';
import { loadDecisionLookup } from '@sync/sync-decisions-io';
import { DEMO_ACCOUNTS, type DemoAccountKey } from '../../../src/demo/demo-dataset';
import { createDemoRoot, demoAccountsConfig } from '../../../src/demo/demo-root';
import { createDemoYnabModel } from '../../../src/demo/demo-ynab';
import { DemoBank } from '../../../src/demo/demo-bank';
import type { YnabModel } from '../../../src/demo/ynab-model';
import { reconcileChipFor } from '@/components/reconcile/reconcile-chip';
import { ApiError } from '@/lib/api-errors';
import { pinClock, unpinClock } from './harness/clock';
import { runSync } from './harness/run-sync';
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
    loadDecisions: () => Promise.resolve(EMPTY_DECISION_LOOKUP),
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

describe("scenario: the demo's two cards reconciled by their bill", () => {
  // The clock is pinned at 2026-06-01 (Israel), so the demo's bills fall on fixed days: the
  // Visa Cal card's upcoming bill on 11 Jun, the Amex card's charged bill on 24 May and its
  // upcoming one on 23 Jun.
  let parent: string;
  let demoRoot: string;
  let ynab: YnabModel;

  const accountOf = (key: DemoAccountKey) => {
    const found = DEMO_ACCOUNTS.find((a) => a.key === key);
    if (!found) throw new Error(`no demo account ${key}`);
    return found;
  };
  const CAL = accountOf('cal7106');
  const AMEX = accountOf('amex7107');

  /** One check job over the two bill cards, through the real worker orchestrator. */
  async function runBillChecks() {
    const today = israelYmd(Date.now());
    const mappings = demoAccountsConfig().mappings.filter((m) =>
      [CAL.id, AMEX.id].includes(m.ynabAccountId ?? '')
    );
    const spec: JobSpec = {
      kind: 'check',
      budgetId: 'last-used',
      sessionsDir: path.join(demoRoot, 'data', 'sessions'),
      checksDir: path.join(demoRoot, ...CHECKS_DIR),
      historySinceDate: '2025-01-01',
      staggerMs: 0,
      showBrowser: false,
      accounts: mappings.map((m) => ({
        ynabAccountId: m.ynabAccountId ?? '',
        ynabAccountName: m.ynabAccountName ?? '',
        provider: m.provider ?? '',
        ...(m.itemName ? { itemName: m.itemName } : {}),
        ...(m.providerAccountNumber ? { providerAccountNumber: m.providerAccountNumber } : {}),
        startDate: today,
      })),
      credentials: { ynabAccessToken: demoCredentialBundle().ynab.accessToken, banks: {} },
    };
    return runSync(
      { configDir: path.join(demoRoot, 'config'), dataDir: path.join(demoRoot, 'data') },
      spec,
      { scraper: new DemoBank({ now: () => Date.now(), sleep: () => Promise.resolve() }), ynab }
    );
  }

  const storedCheck = (id: string) => readReconcileCheck(path.join(demoRoot, ...CHECKS_DIR), id);
  const storedRecord = (id: string) =>
    readReconcileRecord(path.join(demoRoot, ...RECONCILED_DIR), id);

  async function billViews(): Promise<ReconcileAccountView[]> {
    return buildReconcileView({
      loadAccounts: () =>
        Promise.resolve({
          ok: true,
          mappings: [CAL, AMEX].map((a) => ({
            provider: a.sync?.provider ?? '',
            ynabAccountId: a.id,
            ynabAccountName: a.name,
          })),
        }),
      getYnabAccounts: async () => (await ynab.getAccounts('b')).accounts,
      readCheck: storedCheck,
      readRecord: (id) => readReconcileRecord(path.join(demoRoot, ...RECONCILED_DIR), id),
      getAccountRows: async (id, sinceDate) =>
        mapYnabTransactions(
          (await ynab.getTransactions('b', { accountId: id, sinceDate })).transactions
        ),
      loadDecisions: () => loadDecisionLookup(path.join(demoRoot, 'data')),
      now: () => Date.now(),
    });
  }

  beforeEach(async () => {
    pinClock();
    parent = await fs.mkdtemp(path.join(os.tmpdir(), 'reconcile-bill-scenario-'));
    demoRoot = await createDemoRoot({
      checkoutRoot: process.cwd(),
      ynabBaseUrl: 'http://127.0.0.1:9',
      parent,
    });
    ynab = createDemoYnabModel(israelYmd(Date.now()));
  });

  afterEach(async () => {
    unpinClock();
    await fs.rm(parent, { recursive: true, force: true });
  });

  it('checks both cards by bill: 7106 matches its upcoming bill, 7107 its last charged one', async () => {
    const ran = await runBillChecks();
    expect(ran.events.filter((e) => e.type === 'account-error')).toEqual([]);
    expect(ran.events.filter((e) => e.type === 'account-done')).toHaveLength(2);

    const views = await billViews();
    const cal = itemAt(
      views.filter((v) => v.ynabAccountId === CAL.id),
      0
    );
    const amex = itemAt(
      views.filter((v) => v.ynabAccountId === AMEX.id),
      0
    );

    // 7106: the upcoming bill matches once the bank's payment of the earlier bill (uncleared on
    // the card's side) is cleared, and the chip says so.
    expect(cal.state).toBe('matches');
    expect(cal.billingDate).toBe('2026-06-11');
    const calCheck = await storedCheck(CAL.id);
    expect(calCheck?.paymentsToClear).toEqual([
      {
        id: 'bill-cal-payment',
        date: '2026-05-19',
        amountMilli: 50_000,
        payee: 'Transfer : Checking (OZ)',
      },
    ]);
    expect(
      reconcileChipFor(
        cal.state,
        cal.differenceMilli,
        cal.reconciledAt,
        cal.billingDate,
        calCheck?.paymentsToClear.length
      )
    ).toEqual({ text: 'Matches the 11 Jun bill once its payment is cleared', tone: 'pos' });
    expect(calCheck?.bill).toEqual({
      billingDate: '2026-06-11',
      amountMilli: 255_250,
      upToMilli: -305_250,
    });
    expect(calCheck?.reconcileIds.map((r) => r.id).sort()).toEqual([
      'bill-cal-0',
      'bill-cal-1',
      'bill-cal-2',
      'bill-cal-3',
    ]);

    // 7107: the upcoming bill (23 Jun) is off, so the last charged one (24 May) is chosen.
    const amexCheck = await storedCheck(AMEX.id);
    const [upcoming, charged] = amexCheck?.billCandidates ?? [];
    expect(upcoming).toMatchObject({
      billingDate: '2026-06-23',
      amountMilli: 95_000,
      upToMilli: -100_000,
    });
    expect(charged).toMatchObject({
      billingDate: '2026-05-24',
      amountMilli: 200_500,
      upToMilli: -200_500,
    });
    expect(amexCheck?.bill?.billingDate).toBe('2026-05-24');
    expect(amex.state).toBe('matches');
    expect(amex.billingDate).toBe('2026-05-24');
    // The rows to lock are the charged bill's, never the upcoming bill's or the payment.
    const ids = (amexCheck?.reconcileIds ?? []).map((r) => r.id);
    expect(ids.sort()).toEqual(['bill-amex-1', 'bill-amex-2']);
    expect(ids).not.toContain('bill-amex-3');
    expect(ids).not.toContain('bill-amex-4');
    expect(ids).not.toContain('bill-amex-payment');
    expect(amexCheck?.laterBillCleared).toBe(2);
  });

  it('commits by bill: 7106 reconciles once its payment is cleared, 7107 reconciles its charged bill', async () => {
    await runBillChecks();
    const rowsOf = async (accountId: string) =>
      (await ynab.getTransactions('b', { accountId })).transactions;
    const deps: ReconcileServiceDeps = {
      client: ynab,
      budgetId: 'b',
      projectRoot: demoRoot,
      isConfiguredAccount: () => Promise.resolve(true),
      runningJobKind: () => null,
      hasWaitingRows: () => Promise.resolve(false),
      loadDecisions: () => loadDecisionLookup(path.join(demoRoot, 'data')),
      now: () => Date.now(),
    };
    /** What the account's page POSTs: the balance, the rows and the bill its view shows now. */
    const commit = async (accountId: string) => {
      const { check, reconcileCount } = itemAt(
        (await billViews()).filter((v) => v.ynabAccountId === accountId),
        0
      );
      return commitReconcile(
        accountId,
        {
          expectedClearedBalance: check?.providerBalanceMilli ?? 0,
          checkedAt: check?.checkedAt ?? '',
          expectedRows: reconcileCount + (check?.paymentsToClear.length ?? 0),
          expectedBillingDate: check?.bill?.billingDate ?? '',
        },
        deps
      );
    };

    // 7106: its payment is still uncleared, so nothing is sent.
    const calBefore = JSON.stringify(await rowsOf(CAL.id));
    const error = await commit(CAL.id).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, body: { reason: 'paymentNotCleared' } });
    expect(JSON.stringify(await rowsOf(CAL.id))).toBe(calBefore);
    expect(ynab.calls.filter((c) => c.method === 'updateTransactions')).toEqual([]);

    // 7107: the charged bill's two rows are reconciled; the later bill's rows stay cleared.
    const result = await commit(AMEX.id);
    expect(result.reconciled).toBe(2);
    const amexRows = await rowsOf(AMEX.id);
    const clearedOf = (id: string) => amexRows.find((t) => t.id === id)?.cleared;
    expect(clearedOf('bill-amex-1')).toBe('reconciled');
    expect(clearedOf('bill-amex-2')).toBe('reconciled');
    expect(clearedOf('bill-amex-3')).toBe('cleared');
    expect(clearedOf('bill-amex-4')).toBe('cleared');
    expect((await storedRecord(AMEX.id))?.billingDate).toBe('2026-05-24');
    const amexView = itemAt(
      (await billViews()).filter((v) => v.ynabAccountId === AMEX.id),
      0
    );
    expect(amexView.state).toBe('reconciled');
    expect(
      reconcileChipFor(
        amexView.state,
        amexView.differenceMilli,
        amexView.reconciledAt,
        amexView.billingDate
      )
    ).toEqual({ text: 'Reconciled to the 24 May bill', tone: 'pos' });

    // 7106: a person marks the payment cleared on its page, then Reconcile locks the bill's rows
    // and the payment.
    const calCheck = await storedCheck(CAL.id);
    expect(
      await changeCleared(
        CAL.id,
        {
          transactionIds: ['bill-cal-payment'],
          cleared: 'cleared',
          checkedAt: calCheck?.checkedAt ?? '',
        },
        deps
      )
    ).toEqual({ changed: 1 });
    const calResult = await commit(CAL.id);
    expect(calResult.reconciled).toBe(5);
    const calRows = await rowsOf(CAL.id);
    for (const id of ['bill-cal-0', 'bill-cal-1', 'bill-cal-2', 'bill-cal-3', 'bill-cal-payment']) {
      expect(calRows.find((t) => t.id === id)?.cleared).toBe('reconciled');
    }
    const calView = itemAt(
      (await billViews()).filter((v) => v.ynabAccountId === CAL.id),
      0
    );
    expect(calView.state).toBe('reconciled');
    expect(
      reconcileChipFor(
        calView.state,
        calView.differenceMilli,
        calView.reconciledAt,
        calView.billingDate
      )
    ).toEqual({ text: 'Reconciled to the 11 Jun bill', tone: 'pos' });
  });
});
