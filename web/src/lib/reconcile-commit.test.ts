// @vitest-environment node
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decisionStore,
  itemAt,
  providerBill,
  providerTx,
  reconcileCheck,
  syncDecision,
} from '@sync/test-support';
import {
  CHECKS_DIR,
  RECONCILED_DIR,
  readReconcileRecord,
  writeReconcileCheck,
} from '@sync/reconcile-check-io';
import { CHECK_FRESH_MS, buildReconcileCheck, type ReconcileCheck } from '@sync/reconcile-check';
import type { ProviderBill } from '@sync/provider-bills';
import { EMPTY_DECISION_LOOKUP } from '@sync/sync-decisions';
import { DECISIONS_FILE, loadDecisionLookup } from '@sync/sync-decisions-io';
import { mapYnabTransactions } from '@sync/ynab-map';
import {
  MAX_CLEARED_IDS,
  RECONCILE_PATCH_CHUNK,
  YNAB_FULL_HISTORY_SINCE,
} from '@sync/reconcile-commit';
import { FakeYnab, CREATE_TIMEOUT_MESSAGE, makeBudget } from '@/scenarios/harness/fake-ynab';
import { ApiError } from './api-errors';

import { logCapture } from './test-support/log-capture';
import { changeCleared, commitReconcile, type ReconcileServiceDeps } from './reconcile-commit';

const ACCOUNT = 'aa000001-0000-4000-8000-000000000001';
const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const CHECKED_AT = new Date(NOW - 10 * 60_000).toISOString();
const ROW = -1_000;

const log = logCapture();
/** What a request left in the log: each record's event and attributes. */
const logged = async () => (await log.records()).map((r) => [r.event, r.attrs]);

let root: string;
let fake: FakeYnab;
let updateCalls: Array<readonly { id: string; cleared: string }[]>;
let updateImpl: (
  items: readonly { id: string; cleared: 'cleared' | 'uncleared' | 'reconciled' }[]
) => ReturnType<FakeYnab['updateTransactions']>;
let getTransactionsImpl: FakeYnab['getTransactions'];
let deps: ReconcileServiceDeps;
let state: { running: 'sync' | 'check' | null; waiting: boolean; configured: boolean };

function seedRow(
  id: string,
  cleared: 'cleared' | 'uncleared' | 'reconciled',
  extra: { amount?: number; accountId?: string } = {}
): void {
  fake.seed({
    id,
    account_id: extra.accountId ?? ACCOUNT,
    date: '2026-12-01',
    amount: extra.amount ?? ROW,
    cleared,
  });
}

function clearedRows(n: number, prefix = 'c'): string[] {
  const ids = Array.from({ length: n }, (_, i) => `${prefix}${i}`);
  for (const id of ids) seedRow(id, 'cleared');
  return ids;
}

async function clearedBalance(): Promise<number> {
  const accounts = (await fake.getAccounts('b')).accounts;
  return itemAt(
    accounts.filter((a) => a.id === ACCOUNT),
    0
  ).cleared_balance;
}

async function storeCheck(overrides: Partial<ReconcileCheck> = {}): Promise<ReconcileCheck> {
  const check = reconcileCheck({
    ynabAccountId: ACCOUNT,
    checkedAt: CHECKED_AT,
    providerBalanceMilli: await clearedBalance(),
    ...overrides,
  });
  await writeReconcileCheck(check, path.join(root, ...CHECKS_DIR));
  return check;
}

const recordOf = (): ReturnType<typeof readReconcileRecord> =>
  readReconcileRecord(path.join(root, ...RECONCILED_DIR), ACCOUNT);

const commitBody = async (
  overrides: Partial<{ expectedClearedBalance: number; checkedAt: string }> = {}
): Promise<{ expectedClearedBalance: number; checkedAt: string }> => ({
  expectedClearedBalance: await clearedBalance(),
  checkedAt: CHECKED_AT,
  ...overrides,
});

/** The ApiError a promise rejects with, or a failure if it resolves. */
async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(ApiError);
  return error as ApiError;
}

async function expectRefused(
  promise: Promise<unknown>,
  reason: string,
  text: string,
  status = 409
): Promise<void> {
  const error = await refusal(promise);
  expect(error.status).toBe(status);
  expect(error.message).toBe(text);
  expect(error.body).toEqual({ reason });
  expect(updateCalls).toEqual([]);
}

/** One `reconcile.unverified` record of the account, with the code and what failed. */
async function expectUnknownOutcomeLogged(
  change: 'reconciled' | 'uncleared' | 'cleared'
): Promise<void> {
  const unverified = (await log.records()).filter((r) => r.event === 'reconcile.unverified');
  expect(unverified).toHaveLength(1);
  expect(unverified[0]).toMatchObject({
    level: 'warn',
    accountId: ACCOUNT,
    attrs: { change },
    error: { code: 'RECONCILE_UNVERIFIED' },
  });
  expect(unverified[0]?.error?.message).toBeTruthy();
}

const RUNNING = 'A sync or balance check is running. Wait for it to finish.';
const WAITING =
  "Finish reviewing this account's waiting sync first: the balance cannot match while its rows are not in YNAB.";
const NO_CHECK = "Check this account's balance first.";
const CHANGED = 'This account was checked again. Reload the page.';
const STALE = 'The check is over a day old. Check the balance again.';
const NO_BALANCE = 'The provider gave no balance, so this account cannot be reconciled.';
const EXPECTED = 'The balance on screen is not the checked one. Reload the page.';
const OTHER_BILL = 'The bill on screen is not the one compared now. Reload the page.';
const MISMATCH =
  "YNAB's cleared balance no longer equals the provider's balance. Check the balance again.";
const ROWS_SUM =
  "YNAB's rows for this account do not add up to its cleared balance, so nothing was reconciled. Open the account in YNAB and check its transactions.";
const BILL_CHANGED =
  'The rows this bill covers changed in YNAB. Reload the page, or check the balance again.';
const PAYMENT_FIRST = "Mark the card's payment cleared first, on this page.";
const BILL_SUM = 'The rows up to this bill no longer add up to it. Reload the page.';
const ROW_CHANGED = 'This row was already changed or is no longer listed. Reload the page.';
const REFUSED_TEXT = 'YNAB refused the change. Open YNAB to see why; rows already changed stay so.';
const UNCONFIRMED_TEXT =
  'YNAB did not confirm every row. Run it again: rows already changed stay so.';
const NO_ANSWER = 'YNAB did not answer. Open YNAB to see which rows changed, then run it again.';

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'reconcile-commit-'));
  fake = new FakeYnab(makeBudget());
  updateCalls = [];
  updateImpl = (items) => fake.updateTransactions('b', items);
  getTransactionsImpl = (budgetId, options) => fake.getTransactions(budgetId, options);
  state = { running: null, waiting: false, configured: true };
  deps = {
    client: {
      getAccounts: (budgetId) => fake.getAccounts(budgetId),
      getTransactions: (budgetId, options) => getTransactionsImpl(budgetId, options),
      updateTransactions: (_budgetId, items) => {
        updateCalls.push(items.map((i) => ({ ...i })));
        return updateImpl(items);
      },
    },
    budgetId: 'b',
    projectRoot: root,
    isConfiguredAccount: (id) => Promise.resolve(state.configured && id === ACCOUNT),
    runningJobKind: () => state.running,
    hasWaitingRows: () => Promise.resolve(state.waiting),
    loadDecisions: () => loadDecisionLookup(path.join(root, 'data')),
    now: () => NOW,
  };
  await log.start();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await log.stop();
  await fs.rm(root, { recursive: true, force: true });
});

describe('commitReconcile: refusals (each sends nothing to YNAB)', () => {
  beforeEach(() => {
    clearedRows(3);
  });

  it('404s an account id that is not safe or not configured', async () => {
    await storeCheck();
    for (const id of ['../x', '']) {
      const error = await refusal(commitReconcile(id, await commitBody(), deps));
      expect([error.status, error.message]).toEqual([404, 'Unknown account']);
    }
    state.configured = false;
    const error = await refusal(commitReconcile(ACCOUNT, await commitBody(), deps));
    expect([error.status, error.message]).toEqual([404, 'Unknown account']);
    expect(updateCalls).toEqual([]);
  });

  it('jobRunning: a sync or a check is running', async () => {
    await storeCheck();
    state.running = 'check';
    await expectRefused(commitReconcile(ACCOUNT, await commitBody(), deps), 'jobRunning', RUNNING);
    state.running = 'sync';
    await expectRefused(commitReconcile(ACCOUNT, await commitBody(), deps), 'jobRunning', RUNNING);
  });

  it('waitingSession: the account has a waiting review session with rows', async () => {
    await storeCheck();
    state.waiting = true;
    await expectRefused(
      commitReconcile(ACCOUNT, await commitBody(), deps),
      'waitingSession',
      WAITING
    );
  });

  it('sessionUnreadable: a session file that cannot be read may hold the waiting review', async () => {
    await storeCheck();
    vi.stubEnv('YNAB_SYNC_PROJECT_ROOT', root);
    const sessions = path.join(root, 'data', 'sessions');
    await fs.mkdir(sessions, { recursive: true });
    await fs.mkdir(path.join(root, 'config'), { recursive: true });
    await fs.writeFile(path.join(root, 'package.json'), '{}');
    await fs.writeFile(path.join(root, 'config', 'accounts.example.json'), '{}');
    await fs.writeFile(path.join(sessions, 'torn.json'), '{"id":"x",');
    const { hasWaitingRows: _standIn, ...real } = deps;

    const error = await refusal(commitReconcile(ACCOUNT, await commitBody(), real));

    expect([error.status, error.body]).toEqual([409, { reason: 'sessionUnreadable' }]);
    expect(error.message).toContain('data/sessions/torn.json');
    expect(updateCalls).toEqual([]);

    await fs.rm(path.join(sessions, 'torn.json'));
    await expect(commitReconcile(ACCOUNT, await commitBody(), real)).resolves.toMatchObject({
      reconciled: 3,
    });
  });

  it('noCheck: nothing was checked', async () => {
    await expectRefused(
      commitReconcile(ACCOUNT, await commitBody({ checkedAt: CHECKED_AT }), deps),
      'noCheck',
      NO_CHECK
    );
  });

  it('checkChanged: the body names another check', async () => {
    await storeCheck();
    await expectRefused(
      commitReconcile(
        ACCOUNT,
        await commitBody({ checkedAt: new Date(NOW - 20 * 60_000).toISOString() }),
        deps
      ),
      'checkChanged',
      CHANGED
    );
  });

  it('stale: the check is over a day old, and exactly a day is still fresh', async () => {
    const old = new Date(NOW - CHECK_FRESH_MS - 1).toISOString();
    await storeCheck({ checkedAt: old });
    await expectRefused(
      commitReconcile(ACCOUNT, await commitBody({ checkedAt: old }), deps),
      'stale',
      STALE
    );

    const edge = new Date(NOW - CHECK_FRESH_MS).toISOString();
    await storeCheck({ checkedAt: edge });
    const result = await commitReconcile(ACCOUNT, await commitBody({ checkedAt: edge }), deps);
    expect(result.reconciled).toBe(3);
  });

  it('stale: a check dated beyond the clock skew in the future is not fresh', async () => {
    const future = new Date(NOW + 6 * 60_000).toISOString();
    await storeCheck({ checkedAt: future });
    await expectRefused(
      commitReconcile(ACCOUNT, await commitBody({ checkedAt: future }), deps),
      'stale',
      STALE
    );
  });

  it('stale: a check time that is not a date is not fresh', async () => {
    await storeCheck({ checkedAt: 'not-a-date' });
    await expectRefused(
      commitReconcile(ACCOUNT, await commitBody({ checkedAt: 'not-a-date' }), deps),
      'stale',
      STALE
    );
  });

  it('noBalance: the provider gave no balance', async () => {
    await storeCheck({ providerBalanceMilli: null });
    await expectRefused(
      commitReconcile(ACCOUNT, await commitBody(), deps),
      'noBalance',
      NO_BALANCE
    );
  });

  it('expectedMismatch: the balance on screen is not the checked one', async () => {
    await storeCheck();
    await expectRefused(
      commitReconcile(
        ACCOUNT,
        await commitBody({ expectedClearedBalance: (await clearedBalance()) + 1 }),
        deps
      ),
      'expectedMismatch',
      EXPECTED
    );
  });

  it('refuses noBalance and expectedMismatch of a bank or Max check before any YNAB read', async () => {
    const body = await commitBody({ expectedClearedBalance: 1 });
    await storeCheck({ providerBalanceMilli: null });
    const accounts = vi.spyOn(deps.client, 'getAccounts');
    const rows = vi.spyOn(deps.client, 'getTransactions');
    await expectRefused(commitReconcile(ACCOUNT, body, deps), 'noBalance', NO_BALANCE);
    await storeCheck({ providerBalanceMilli: 3 * ROW });
    await expectRefused(commitReconcile(ACCOUNT, body, deps), 'expectedMismatch', EXPECTED);
    expect(accounts).not.toHaveBeenCalled();
    expect(rows).not.toHaveBeenCalled();
  });

  it('balanceMismatch: YNAB changed after the check (Review Focus 2)', async () => {
    await storeCheck();
    // A sync cleared one more row after the check.
    seedRow('late', 'cleared');
    await expectRefused(
      commitReconcile(ACCOUNT, await commitBody({ expectedClearedBalance: 3 * ROW }), deps),
      'balanceMismatch',
      MISMATCH
    );
  });

  it('sumMismatch: the account balance agrees but the rows do not', async () => {
    await storeCheck();
    const expected = await clearedBalance();
    seedRow('late', 'cleared');
    deps.client.getAccounts = (budgetId) =>
      fake.getAccounts(budgetId).then((r) => ({
        accounts: r.accounts.map((a) => ({ ...a, cleared_balance: expected })),
      }));
    await expectRefused(
      commitReconcile(ACCOUNT, await commitBody({ expectedClearedBalance: expected }), deps),
      'sumMismatch',
      ROWS_SUM
    );
  });

  it('checks the refusals in the table order', async () => {
    // Everything wrong at once → the first row of the table wins, then each next.
    state.running = 'check';
    state.waiting = true;
    await expectRefused(
      commitReconcile(ACCOUNT, { expectedClearedBalance: 1, checkedAt: 'x' }, deps),
      'jobRunning',
      RUNNING
    );
    state.running = null;
    await expectRefused(
      commitReconcile(ACCOUNT, { expectedClearedBalance: 1, checkedAt: 'x' }, deps),
      'waitingSession',
      WAITING
    );
    state.waiting = false;
    await expectRefused(
      commitReconcile(ACCOUNT, { expectedClearedBalance: 1, checkedAt: 'x' }, deps),
      'noCheck',
      NO_CHECK
    );
    const old = new Date(NOW - CHECK_FRESH_MS - 1).toISOString();
    await storeCheck({ checkedAt: old, providerBalanceMilli: null });
    await expectRefused(
      commitReconcile(ACCOUNT, { expectedClearedBalance: 1, checkedAt: 'x' }, deps),
      'checkChanged',
      CHANGED
    );
    await expectRefused(
      commitReconcile(ACCOUNT, { expectedClearedBalance: 1, checkedAt: old }, deps),
      'stale',
      STALE
    );
    await storeCheck({ providerBalanceMilli: null });
    await expectRefused(
      commitReconcile(ACCOUNT, { expectedClearedBalance: 1, checkedAt: CHECKED_AT }, deps),
      'noBalance',
      NO_BALANCE
    );
    await storeCheck();
    await expectRefused(
      commitReconcile(ACCOUNT, { expectedClearedBalance: 1, checkedAt: CHECKED_AT }, deps),
      'expectedMismatch',
      EXPECTED
    );
  });

  it('writes no record on a refusal', async () => {
    await storeCheck();
    state.running = 'sync';
    await refusal(commitReconcile(ACCOUNT, await commitBody(), deps));
    expect(await recordOf()).toBeNull();
  });
});

/**
 * YNAB's answer to an account read: with no `since_date` it lists only about the last year
 * (measured 2026-12-21: 347 of 2201 rows, the earliest a year back), so a gate that sums that
 * list misses every older row while `cleared_balance` still counts them.
 */
const YNAB_DEFAULT_WINDOW_START = '2025-12-19';
function answerLikeYnab(): void {
  getTransactionsImpl = async (budgetId, options) => {
    const resp = await fake.getTransactions(budgetId, options);
    if (options?.sinceDate !== undefined) return resp;
    return {
      ...resp,
      transactions: resp.transactions.filter((t) => t.date >= YNAB_DEFAULT_WINDOW_START),
    };
  };
}

describe('commitReconcile: the write', () => {
  it('sends only { id, cleared: "reconciled" } for the cleared rows, and records it', async () => {
    const ids = clearedRows(3);
    seedRow('u1', 'uncleared');
    seedRow('r1', 'reconciled');
    seedRow('del', 'cleared');
    await fake.deleteTransaction('b', 'del');
    seedRow('other', 'cleared', { accountId: 'aa000003-0000-4000-8000-000000000003' });
    await storeCheck();
    const before = await clearedBalance();

    const result = await commitReconcile(ACCOUNT, await commitBody(), deps);

    expect(updateCalls).toEqual([ids.map((id) => ({ id, cleared: 'reconciled' }))]);
    expect(result).toEqual({
      reconciled: 3,
      reconciledAt: new Date(NOW).toISOString(),
      clearedBalance: before,
    });
    expect(ids.map((id) => fake.byId(id)?.cleared)).toEqual([
      'reconciled',
      'reconciled',
      'reconciled',
    ]);
    expect(fake.byId('u1')?.cleared).toBe('uncleared');
    expect(fake.byId('other')?.cleared).toBe('cleared');
    expect(await recordOf()).toEqual({
      schemaVersion: 1,
      ynabAccountId: ACCOUNT,
      reconciledAt: new Date(NOW).toISOString(),
      clearedBalanceMilli: before,
    });
    expect(await logged()).toEqual([
      ['reconcile.started', { change: 'reconciled', rows: 3 }],
      ['reconcile.completed', { change: 'reconciled', rows: 3 }],
    ]);
    expect((await log.records()).map((r) => r.accountId)).toEqual([ACCOUNT, ACCOUNT]);
  });

  it('reconciles 450 cleared rows in three PATCHes of 200, 200 and 50 (Review Focus 1)', async () => {
    const ids = clearedRows(450);
    await storeCheck();

    const result = await commitReconcile(ACCOUNT, await commitBody(), deps);

    expect(RECONCILE_PATCH_CHUNK).toBe(200);
    expect(updateCalls.map((c) => c.length)).toEqual([200, 200, 50]);
    expect(result.reconciled).toBe(450);
    expect(ids.every((id) => fake.byId(id)?.cleared === 'reconciled')).toBe(true);
    expect(await recordOf()).not.toBeNull();
  });

  it('with no cleared rows sends nothing, answers reconciled 0 and still writes the record', async () => {
    seedRow('r1', 'reconciled');
    seedRow('u1', 'uncleared');
    await storeCheck();

    const result = await commitReconcile(ACCOUNT, await commitBody(), deps);

    expect(updateCalls).toEqual([]);
    expect(result.reconciled).toBe(0);
    expect((await recordOf())?.reconciledAt).toBe(new Date(NOW).toISOString());
    expect((await logged()).at(-1)).toEqual([
      'reconcile.completed',
      { change: 'reconciled', rows: 0 },
    ]);
  });

  it('serialises a double click: the second finds nothing to reconcile (Review Focus 4)', async () => {
    clearedRows(4);
    await storeCheck();
    let inFlight = 0;
    let most = 0;
    const base = updateImpl;
    updateImpl = async (items) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const answer = await base(items);
      inFlight -= 1;
      return answer;
    };
    const body = await commitBody();

    const [a, b] = await Promise.all([
      commitReconcile(ACCOUNT, body, deps),
      commitReconcile(ACCOUNT, body, deps),
    ]);

    expect([a.reconciled, b.reconciled]).toEqual([4, 0]);
    expect(updateCalls).toHaveLength(1);
    expect(most).toBe(1);
    expect(await recordOf()).not.toBeNull();
  });

  it('a timeout after YNAB applied it is a success after the read-back (Review Focus 3)', async () => {
    const ids = clearedRows(3);
    await storeCheck();
    const base = updateImpl;
    updateImpl = async (items) => {
      await base(items);
      throw new Error(CREATE_TIMEOUT_MESSAGE);
    };

    const result = await commitReconcile(ACCOUNT, await commitBody(), deps);

    expect(result.reconciled).toBe(3);
    expect(ids.every((id) => fake.byId(id)?.cleared === 'reconciled')).toBe(true);
    expect(await recordOf()).not.toBeNull();
    await expectUnknownOutcomeLogged('reconciled');
    expect((await logged()).at(-1)).toEqual([
      'reconcile.completed',
      { change: 'reconciled', rows: 3 },
    ]);
  });

  it('a timeout on a first chunk stops the run even when it applied: no later chunk, a 502', async () => {
    const ids = clearedRows(450);
    await storeCheck();
    const base = updateImpl;
    updateImpl = async (items) => {
      await base(items);
      throw new Error(CREATE_TIMEOUT_MESSAGE);
    };

    const error = await refusal(commitReconcile(ACCOUNT, await commitBody(), deps));

    expect(error.status).toBe(502);
    expect(error.message).toBe(UNCONFIRMED_TEXT);
    expect(error.body).toEqual({ reconciled: 200, remaining: 250 });
    expect(updateCalls.map((c) => c.length)).toEqual([200]);
    expect(ids.filter((id) => fake.byId(id)?.cleared === 'reconciled')).toHaveLength(200);
    expect(await recordOf()).toBeNull();
  });

  it('a timeout that applied nothing is a 502 with counts and no record', async () => {
    clearedRows(3);
    await storeCheck();
    updateImpl = () => Promise.reject(new Error(CREATE_TIMEOUT_MESSAGE));

    const error = await refusal(commitReconcile(ACCOUNT, await commitBody(), deps));

    expect(error.status).toBe(502);
    expect(error.message).toBe(UNCONFIRMED_TEXT);
    expect(error.body).toEqual({ reconciled: 0, remaining: 3 });
    expect(await recordOf()).toBeNull();
  });

  it('stops after a chunk that did not apply: no later chunk, counts of the rest', async () => {
    clearedRows(450);
    await storeCheck();
    const base = updateImpl;
    let call = 0;
    updateImpl = (items) => {
      call += 1;
      if (call === 2) return Promise.reject(new Error(CREATE_TIMEOUT_MESSAGE));
      return base(items);
    };

    const error = await refusal(commitReconcile(ACCOUNT, await commitBody(), deps));

    expect(error.status).toBe(502);
    expect(error.body).toEqual({ reconciled: 200, remaining: 250 });
    expect(updateCalls.map((c) => c.length)).toEqual([200, 200]);
    expect(await recordOf()).toBeNull();
  });

  it('a 4xx from the first chunk is a 502 with the refusal text, no later chunk, no record', async () => {
    clearedRows(450);
    await storeCheck();
    updateImpl = () => Promise.reject(new Error('YNAB API error (400): Bad Request'));

    const error = await refusal(commitReconcile(ACCOUNT, await commitBody(), deps));

    expect(error.status).toBe(502);
    expect(error.message).toBe(REFUSED_TEXT);
    expect(error.body).toEqual({ reconciled: 0, remaining: 450 });
    expect(updateCalls).toHaveLength(1);
    expect(await recordOf()).toBeNull();
  });

  it('logs only the status of a YNAB error, never its detail', async () => {
    const ids = clearedRows(2);
    await storeCheck();
    updateImpl = () =>
      Promise.reject(new Error(`YNAB API error (400): transaction ${itemAt(ids, 0)} is invalid`));

    await refusal(commitReconcile(ACCOUNT, await commitBody(), deps));

    const text = await log.text();
    expect(text).toContain('YNAB API error (400)');
    // As a whole word: two characters turn up inside a trace id by chance.
    expect(text).not.toMatch(new RegExp(`\\b${itemAt(ids, 0)}\\b`));
  });

  it('a 200 that leaves an id unchanged is a 502, never a success (Review Focus 6)', async () => {
    const ids = clearedRows(3);
    await storeCheck();
    fake.ignoreClearedUpdatesFor([itemAt(ids, 1)]);

    const error = await refusal(commitReconcile(ACCOUNT, await commitBody(), deps));

    expect(error.status).toBe(502);
    expect(error.message).toBe(UNCONFIRMED_TEXT);
    expect(error.body).toEqual({ reconciled: 2, remaining: 1 });
    expect(fake.byId(itemAt(ids, 1))?.cleared).toBe('cleared');
    expect(await recordOf()).toBeNull();
    await expectUnknownOutcomeLogged('reconciled');
  });

  it('a 200 that names a different cleared value is not verified either', async () => {
    clearedRows(2);
    await storeCheck();
    const base = updateImpl;
    updateImpl = async (items) => {
      const answer = await base(items);
      return {
        ...answer,
        transactions: (answer.transactions ?? []).map((t) => ({
          ...t,
          cleared: 'cleared' as const,
        })),
      };
    };

    // The model did apply it, so the read-back finds every row done: success.
    const result = await commitReconcile(ACCOUNT, await commitBody(), deps);
    expect(result.reconciled).toBe(2);
    await expectUnknownOutcomeLogged('reconciled');
  });

  it('says YNAB did not answer when the read-back itself fails, with no record', async () => {
    clearedRows(2);
    await storeCheck();
    updateImpl = () => Promise.reject(new Error(CREATE_TIMEOUT_MESSAGE));
    let reads = 0;
    getTransactionsImpl = (budgetId, options) => {
      reads += 1;
      if (reads === 1) return fake.getTransactions(budgetId, options);
      return Promise.reject(new Error('network down'));
    };

    const error = await refusal(commitReconcile(ACCOUNT, await commitBody(), deps));

    expect(error.status).toBe(502);
    expect(error.message).toBe(NO_ANSWER);
    expect(error.body).toEqual({});
    expect(await recordOf()).toBeNull();
  });

  it('reads the whole history, so rows over a year old count and an old cleared row is reconciled', async () => {
    answerLikeYnab();
    fake.seed({
      id: 'old-r',
      account_id: ACCOUNT,
      date: '2016-10-01',
      amount: 37_550_880,
      cleared: 'reconciled',
    });
    fake.seed({
      id: 'old-c',
      account_id: ACCOUNT,
      date: '2024-03-01',
      amount: -2_000,
      cleared: 'cleared',
    });
    const ids = clearedRows(2);
    await storeCheck();

    const result = await commitReconcile(ACCOUNT, await commitBody(), deps);

    expect(result.reconciled).toBe(3);
    expect(fake.byId('old-c')?.cleared).toBe('reconciled');
    expect(ids.every((id) => fake.byId(id)?.cleared === 'reconciled')).toBe(true);
    expect(await recordOf()).not.toBeNull();
  });

  it('asks for the whole history on every read: the gate, the read-back and the cleared route', async () => {
    const sinces: Array<string | undefined> = [];
    getTransactionsImpl = (budgetId, options) => {
      sinces.push(options?.sinceDate);
      return fake.getTransactions(budgetId, options);
    };
    const ids = clearedRows(2);
    await storeCheck({
      clearedInYnabNotAtSource: ids.map((ynabId) => ({
        ynabId,
        date: '2026-12-01',
        amountMilli: ROW,
        payee: 'Alex',
      })),
    });
    updateImpl = () => Promise.reject(new Error(CREATE_TIMEOUT_MESSAGE));
    await refusal(commitReconcile(ACCOUNT, await commitBody(), deps));
    updateImpl = (items) => fake.updateTransactions('b', items);
    await changeCleared(
      ACCOUNT,
      { transactionIds: ids, cleared: 'uncleared', checkedAt: CHECKED_AT },
      deps
    );

    expect(YNAB_FULL_HISTORY_SINCE).toBe('1970-01-01');
    expect(sinces).toEqual([
      YNAB_FULL_HISTORY_SINCE,
      YNAB_FULL_HISTORY_SINCE,
      YNAB_FULL_HISTORY_SINCE,
    ]);
  });

  it('says that YNAB took the change even when the record of it cannot be written', async () => {
    clearedRows(2);
    await storeCheck();
    // A file where the folder must be: the record's own write fails, after YNAB has verified.
    await fs.writeFile(path.join(root, ...RECONCILED_DIR), 'x');

    await expect(commitReconcile(ACCOUNT, await commitBody(), deps)).rejects.toThrow();

    expect((await logged()).at(-1)).toEqual([
      'reconcile.completed',
      { change: 'reconciled', rows: 2 },
    ]);
  });

  it('keeps why YNAB could not be asked, or did not confirm, as the cause of its answer', async () => {
    clearedRows(2);
    await storeCheck();
    updateImpl = () => Promise.reject(new Error('first failure'));
    const body = await commitBody();
    expect((await refusal(commitReconcile(ACCOUNT, body, deps))).cause).toMatchObject({
      message: 'first failure',
    });

    let reads = 0;
    getTransactionsImpl = (budgetId, options) =>
      reads++ === 0
        ? fake.getTransactions(budgetId, options)
        : Promise.reject(new Error('second failure'));
    const unread = await refusal(commitReconcile(ACCOUNT, body, deps));
    expect(unread.message).toBe(NO_ANSWER);
    expect(unread.cause).toMatchObject({ message: 'second failure' });
  });

  it('never logs an amount or a row', async () => {
    clearedRows(2);
    await storeCheck();
    await commitReconcile(ACCOUNT, await commitBody(), deps);
    const text = await log.text();
    expect(text).not.toMatch(/\bc0\b/);
    expect(text).not.toContain(String(ROW));
  });
});

describe('changeCleared', () => {
  let ids: string[];
  const body = (
    over: Partial<{
      transactionIds: string[];
      cleared: 'uncleared' | 'cleared';
      checkedAt: string;
    }> = {}
  ): { transactionIds: string[]; cleared: 'uncleared' | 'cleared'; checkedAt: string } => ({
    transactionIds: ids,
    cleared: 'uncleared',
    checkedAt: CHECKED_AT,
    ...over,
  });
  const listed = (
    list: string[]
  ): { ynabId: string; date: string; amountMilli: number; payee: string }[] =>
    list.map((ynabId) => ({ ynabId, date: '2026-12-01', amountMilli: ROW, payee: 'Alex' }));

  beforeEach(async () => {
    ids = clearedRows(2, 'x');
    seedRow('done', 'uncleared');
    await storeCheck({
      providerBalanceMilli: null,
      clearedInYnabNotAtSource: listed(ids),
      completedAtSourceUnclearedInYnab: listed(['done']),
    });
  });

  it('marks listed cleared rows uncleared, sending only { id, cleared }', async () => {
    const result = await changeCleared(ACCOUNT, body(), deps);

    expect(result).toEqual({ changed: 2 });
    expect(updateCalls).toEqual([ids.map((id) => ({ id, cleared: 'uncleared' }))]);
    expect(ids.map((id) => fake.byId(id)?.cleared)).toEqual(['uncleared', 'uncleared']);
    expect(await recordOf()).toBeNull();
    expect(await logged()).toEqual([
      ['reconcile.started', { change: 'uncleared', rows: 2, ids: ids.join(' ') }],
      ['reconcile.completed', { change: 'uncleared', rows: 2 }],
    ]);
  });

  it('marks a listed done row cleared', async () => {
    const result = await changeCleared(
      ACCOUNT,
      body({ transactionIds: ['done'], cleared: 'cleared' }),
      deps
    );

    expect(result).toEqual({ changed: 1 });
    expect(updateCalls).toEqual([[{ id: 'done', cleared: 'cleared' }]]);
    expect(fake.byId('done')?.cleared).toBe('cleared');
  });

  it('allows a check with no provider balance, and a waiting session', async () => {
    state.waiting = true;
    await expect(changeCleared(ACCOUNT, body(), deps)).resolves.toEqual({ changed: 2 });
  });

  it('404s an unknown account', async () => {
    state.configured = false;
    const error = await refusal(changeCleared(ACCOUNT, body(), deps));
    expect(error.status).toBe(404);
    expect(error.message).toBe('Unknown account');
    const bad = await refusal(changeCleared('../x', body(), deps));
    expect(bad.status).toBe(404);
  });

  it('jobRunning', async () => {
    state.running = 'sync';
    await expectRefused(changeCleared(ACCOUNT, body(), deps), 'jobRunning', RUNNING);
  });

  it('noCheck', async () => {
    await fs.rm(path.join(root, ...CHECKS_DIR), { recursive: true, force: true });
    await expectRefused(changeCleared(ACCOUNT, body(), deps), 'noCheck', NO_CHECK);
  });

  it('checkChanged', async () => {
    await expectRefused(
      changeCleared(ACCOUNT, body({ checkedAt: new Date(NOW - 1).toISOString() }), deps),
      'checkChanged',
      CHANGED
    );
  });

  it('stale', async () => {
    const old = new Date(NOW - CHECK_FRESH_MS - 1).toISOString();
    await storeCheck({ checkedAt: old, clearedInYnabNotAtSource: listed(ids) });
    await expectRefused(changeCleared(ACCOUNT, body({ checkedAt: old }), deps), 'stale', STALE);
  });

  it('refuses an id that is now reconciled, deleted, or not in the check (Review Focus 5)', async () => {
    seedRow('rec', 'reconciled');
    seedRow('gone', 'cleared');
    await fake.deleteTransaction('b', 'gone');
    seedRow('unlisted', 'cleared');
    await storeCheck({
      providerBalanceMilli: null,
      clearedInYnabNotAtSource: listed([...ids, 'rec', 'gone']),
    });

    await expectRefused(
      changeCleared(ACCOUNT, body({ transactionIds: ['rec'] }), deps),
      'notInExpectedState',
      ROW_CHANGED
    );
    await expectRefused(
      changeCleared(ACCOUNT, body({ transactionIds: ['gone'] }), deps),
      'notInExpectedState',
      ROW_CHANGED
    );
    await expectRefused(
      changeCleared(ACCOUNT, body({ transactionIds: ['unlisted'] }), deps),
      'notInCheck',
      ROW_CHANGED
    );
    // One bad id refuses the whole request.
    await expectRefused(
      changeCleared(ACCOUNT, body({ transactionIds: [...ids, 'rec'] }), deps),
      'notInExpectedState',
      ROW_CHANGED
    );
    expect(fake.byId('rec')?.cleared).toBe('reconciled');
  });

  it('refuses an empty list and more than MAX_CLEARED_IDS ids', async () => {
    await expectRefused(
      changeCleared(ACCOUNT, body({ transactionIds: [] }), deps),
      'empty',
      ROW_CHANGED
    );
    const many = Array.from({ length: MAX_CLEARED_IDS + 1 }, (_, i) => `m${i}`);
    await expectRefused(
      changeCleared(ACCOUNT, body({ transactionIds: many }), deps),
      'tooMany',
      ROW_CHANGED
    );
  });

  it('refuses an empty or oversized request before any YNAB read', async () => {
    let reads = 0;
    getTransactionsImpl = (budgetId, options) => {
      reads += 1;
      return fake.getTransactions(budgetId, options);
    };
    await expectRefused(
      changeCleared(ACCOUNT, body({ transactionIds: [] }), deps),
      'empty',
      ROW_CHANGED
    );
    const many = Array.from({ length: MAX_CLEARED_IDS + 1 }, (_, i) => `m${i}`);
    await expectRefused(
      changeCleared(ACCOUNT, body({ transactionIds: many }), deps),
      'tooMany',
      ROW_CHANGED
    );
    expect(reads).toBe(0);
  });

  it('a 200 that leaves a row unchanged is a 502 with changed and remaining', async () => {
    fake.ignoreClearedUpdatesFor([itemAt(ids, 0)]);

    const error = await refusal(changeCleared(ACCOUNT, body(), deps));

    expect(error.status).toBe(502);
    expect(error.message).toBe(UNCONFIRMED_TEXT);
    expect(error.body).toEqual({ changed: 1, remaining: 1 });
    await expectUnknownOutcomeLogged('uncleared');
  });

  it('a 4xx is a 502 with the refusal text', async () => {
    updateImpl = () => Promise.reject(new Error('YNAB API error (409): Conflict'));
    const error = await refusal(changeCleared(ACCOUNT, body(), deps));
    expect(error.status).toBe(502);
    expect(error.message).toBe(REFUSED_TEXT);
    expect(error.body).toEqual({ changed: 0, remaining: 2 });
  });

  it('succeeds after a timeout that applied', async () => {
    const base = updateImpl;
    updateImpl = async (items) => {
      await base(items);
      throw new Error(CREATE_TIMEOUT_MESSAGE);
    };
    await expect(changeCleared(ACCOUNT, body(), deps)).resolves.toEqual({ changed: 2 });
  });

  it('holds the same lock as a commit: the two never run at once', async () => {
    await storeCheck({
      clearedInYnabNotAtSource: listed(ids),
      completedAtSourceUnclearedInYnab: listed(['done']),
    });
    let inFlight = 0;
    let most = 0;
    const base = updateImpl;
    updateImpl = async (items) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const answer = await base(items);
      inFlight -= 1;
      return answer;
    };
    const commit = commitReconcile(ACCOUNT, await commitBody(), deps);
    const change = changeCleared(ACCOUNT, body({ transactionIds: [itemAt(ids, 0)] }), deps);

    const [committed, changed] = await Promise.allSettled([commit, change]);

    // The commit ran first and reconciled both rows; the change then found its row reconciled.
    expect(committed.status).toBe('fulfilled');
    expect(changed.status).toBe('rejected');
    expect((changed as PromiseRejectedResult).reason).toMatchObject({
      status: 409,
      body: { reason: 'notInExpectedState' },
    });
    expect(most).toBe(1);
    expect(updateCalls).toHaveLength(1);
    expect(fake.byId(itemAt(ids, 0))?.cleared).toBe('reconciled');
  });

  it('checks the refusals in the table order', async () => {
    const attempt = (over: Parameters<typeof body>[0], checkedAt = 'x') =>
      changeCleared(ACCOUNT, body({ ...over, checkedAt }), deps);
    state.running = 'check';
    await expectRefused(attempt({}), 'jobRunning', RUNNING);
    state.running = null;
    await fs.rm(path.join(root, ...CHECKS_DIR), { recursive: true, force: true });
    await expectRefused(attempt({}), 'noCheck', NO_CHECK);
    const old = new Date(NOW - CHECK_FRESH_MS - 1).toISOString();
    await storeCheck({ checkedAt: old, clearedInYnabNotAtSource: listed(ids) });
    await expectRefused(attempt({}), 'checkChanged', CHANGED);
    await expectRefused(attempt({}, old), 'stale', STALE);
    await storeCheck({ clearedInYnabNotAtSource: listed(ids) });
    await expectRefused(attempt({ transactionIds: [] }, CHECKED_AT), 'empty', ROW_CHANGED);
    await expectRefused(
      attempt({ transactionIds: ['nope'] }, CHECKED_AT),
      'notInCheck',
      ROW_CHANGED
    );
  });
});

describe('commitReconcile: a card check stored without its bills', () => {
  // Nothing to compare again from: the stored bill and ids are what the gate judges.
  const BILLING_DATE = '2026-12-12';

  /** An older reconciled row, two bill rows, a later-bill cleared row and the bill's payment. */
  function seedBill(payment: 'cleared' | 'uncleared' = 'cleared'): void {
    seedRow('old', 'reconciled', { amount: -5_000 });
    seedRow('b1', 'cleared', { amount: -1_000 });
    seedRow('b2', 'cleared', { amount: -1_000 });
    seedRow('later', 'cleared', { amount: -2_000 });
    seedRow('pay', payment, { amount: 1_500 });
  }

  const billCheck = (overrides: Partial<ReconcileCheck> = {}): Promise<ReconcileCheck> =>
    storeCheck({
      basis: 'bill',
      providerBalanceMilli: -5_500,
      bill: { billingDate: BILLING_DATE, amountMilli: 5_500, upToMilli: -5_500 },
      reconcileIds: [
        { id: 'b1', amountMilli: -1_000 },
        { id: 'b2', amountMilli: -1_000 },
      ],
      laterBillCleared: 1,
      paymentsToClear: [
        { id: 'pay', date: '2026-12-05', amountMilli: 1_500, payee: 'Transfer : Checking (OZ)' },
      ],
      ...overrides,
    });

  const billBody = (): {
    expectedClearedBalance: number;
    checkedAt: string;
    expectedRows: number;
    expectedBillingDate: string;
  } => ({
    expectedClearedBalance: -5_500,
    checkedAt: CHECKED_AT,
    expectedRows: 3,
    expectedBillingDate: BILLING_DATE,
  });

  it('reconciles the bill rows and the payment, leaves the later bill cleared, records the bill', async () => {
    seedBill();
    await billCheck();

    const result = await commitReconcile(ACCOUNT, billBody(), deps);

    expect(updateCalls).toHaveLength(1);
    const sent = itemAt(updateCalls, 0);
    expect(sent.map((p) => p.id).sort()).toEqual(['b1', 'b2', 'pay']);
    expect(sent.every((p) => Object.keys(p).sort().join() === 'cleared,id')).toBe(true);
    expect(sent.every((p) => p.cleared === 'reconciled')).toBe(true);
    expect(fake.byId('later')?.cleared).toBe('cleared');
    expect(fake.byId('b1')?.cleared).toBe('reconciled');
    expect(result).toEqual({
      reconciled: 3,
      reconciledAt: new Date(NOW).toISOString(),
      clearedBalance: -5_500,
    });
    expect(await recordOf()).toEqual({
      schemaVersion: 1,
      ynabAccountId: ACCOUNT,
      reconciledAt: new Date(NOW).toISOString(),
      clearedBalanceMilli: -5_500,
      billingDate: BILLING_DATE,
    });
  });

  it('a second commit on the same check answers reconciled 0, sends nothing and rewrites the record', async () => {
    seedBill();
    await billCheck();
    await commitReconcile(ACCOUNT, billBody(), deps);
    updateCalls = [];
    const later = new Date(NOW + 60_000).getTime();
    deps = { ...deps, now: () => later };

    const result = await commitReconcile(ACCOUNT, billBody(), deps);

    expect(updateCalls).toEqual([]);
    expect(result).toEqual({
      reconciled: 0,
      reconciledAt: new Date(later).toISOString(),
      clearedBalance: -5_500,
    });
    expect(await recordOf()).toMatchObject({
      reconciledAt: new Date(later).toISOString(),
      billingDate: BILLING_DATE,
    });
  });

  it('billRowsChanged: a row of the bill changed since the check; nothing is sent', async () => {
    seedBill();
    await billCheck();
    // b2 was cleared at the check; a person has since set it back to uncleared.
    await fake.updateTransactions('b', [{ id: 'b2', cleared: 'uncleared' }]);

    await expectRefused(
      commitReconcile(ACCOUNT, billBody(), deps),
      'billRowsChanged',
      BILL_CHANGED
    );
    expect(await recordOf()).toBeNull();
  });

  it('paymentNotCleared: the payment is still uncleared; nothing is sent', async () => {
    seedBill('uncleared');
    await billCheck();

    await expectRefused(
      commitReconcile(ACCOUNT, billBody(), deps),
      'paymentNotCleared',
      PAYMENT_FIRST
    );
    expect(await recordOf()).toBeNull();
  });

  it('sumMismatch: the rows no longer add up to the bill; nothing is sent', async () => {
    seedBill();
    seedRow('extra', 'reconciled', { amount: -300 });
    await billCheck();

    await expectRefused(commitReconcile(ACCOUNT, billBody(), deps), 'sumMismatch', BILL_SUM);
  });

  it('does not compare the cleared balance: it differs from the bill and still commits', async () => {
    seedBill();
    await billCheck();
    // YNAB's cleared balance (rows incl. the later bill) is -7000+1500-... not the bill's.
    expect(await clearedBalance()).not.toBe(-5_500);

    await expect(commitReconcile(ACCOUNT, billBody(), deps)).resolves.toMatchObject({
      reconciled: 3,
    });
  });

  it('refuses a waiting session before any YNAB read', async () => {
    seedBill();
    await billCheck();
    const reads = vi.spyOn(deps.client, 'getTransactions');
    state.waiting = true;
    await expectRefused(commitReconcile(ACCOUNT, billBody(), deps), 'waitingSession', WAITING);
    expect(reads).not.toHaveBeenCalled();
  });

  it('expectedMismatch: the balance on screen is not the stored bill', async () => {
    seedBill();
    await billCheck();
    await expectRefused(
      commitReconcile(ACCOUNT, { ...billBody(), expectedClearedBalance: 1 }, deps),
      'expectedMismatch',
      EXPECTED
    );
  });

  it('reads the whole history, not YNAB default year', async () => {
    seedBill();
    await billCheck();
    const reads = vi.spyOn(deps.client, 'getTransactions');
    await commitReconcile(ACCOUNT, billBody(), deps);
    expect(reads.mock.calls[0]?.[1]).toMatchObject({ sinceDate: YNAB_FULL_HISTORY_SINCE });
  });

  it('with every row already reconciled it writes the record and sends nothing', async () => {
    seedRow('old', 'reconciled', { amount: -5_500 });
    await billCheck({ reconcileIds: [], paymentsToClear: [], laterBillCleared: 0 });

    const result = await commitReconcile(ACCOUNT, billBody(), deps);

    expect(updateCalls).toEqual([]);
    expect(result.reconciled).toBe(0);
    expect(await recordOf()).toMatchObject({
      billingDate: BILLING_DATE,
      clearedBalanceMilli: -5_500,
    });
  });

  it('an unknown outcome is read back: success when every id landed, no record otherwise', async () => {
    seedBill();
    await billCheck();
    const base = updateImpl;
    updateImpl = async (items) => {
      await base(items);
      throw new Error('socket hang up');
    };
    await expect(commitReconcile(ACCOUNT, billBody(), deps)).resolves.toMatchObject({
      reconciled: 3,
    });
    await expectUnknownOutcomeLogged('reconciled');
    expect(await recordOf()).toMatchObject({ billingDate: BILLING_DATE });
  });

  it('an unknown outcome that did not land is a 502 and writes no record', async () => {
    seedBill();
    await billCheck();
    updateImpl = () => Promise.reject(new Error('YNAB API error (400): Bad Request'));

    const error = await refusal(commitReconcile(ACCOUNT, billBody(), deps));

    expect(error.status).toBe(502);
    expect(error.body).toEqual({ reconciled: 0, remaining: 3 });
    expect(await recordOf()).toBeNull();
  });
});

describe('a card check that kept its bills is compared again', () => {
  // Card 7103, invented sums: ₪140 charged on 10 December for a and b, ₪25 coming on 10 January.
  const LAST = '2026-12-10';
  const UP = '2027-01-10';
  const BANK_ACCOUNT = 'aa000003-0000-4000-8000-000000000003';
  const PURCHASES = {
    a: { date: '2026-11-20', shekel: -100, billingDate: LAST },
    b: { date: '2026-12-01', shekel: -40, billingDate: LAST },
    later: { date: '2026-12-12', shekel: -25, billingDate: UP },
  } as const;

  type Purchase = { date: string; shekel: number; billingDate: string };

  const seedPurchase = (
    key: keyof typeof PURCHASES,
    cleared: 'cleared' | 'uncleared' | 'reconciled' = 'cleared',
    date: string = PURCHASES[key].date
  ): void => {
    fake.seed({
      id: `y-${key}`,
      account_id: ACCOUNT,
      date,
      amount: PURCHASES[key].shekel * 1_000,
      payee_name: `Card 7103 ${key}`,
      cleared,
    });
  };
  /** The bank's payment of the December bill, as a transfer on the card's side. */
  const seedPayment = (cleared: 'cleared' | 'uncleared'): void => {
    fake.seed({
      id: 'y-pay',
      account_id: ACCOUNT,
      date: LAST,
      amount: 140_000,
      payee_name: 'Transfer : Checking',
      transfer_account_id: BANK_ACCOUNT,
      cleared,
    });
  };

  /** Stores the check a check job would write now, from the rows YNAB holds now. */
  async function storeCardCheck(
    bills: ProviderBill[] = [
      providerBill({ billingDate: LAST, shekel: 140 }),
      providerBill({ billingDate: UP, shekel: 25 }),
    ],
    purchases: Record<string, Purchase> = PURCHASES
  ): Promise<ReconcileCheck> {
    const { transactions } = await fake.getTransactions('b', { accountId: ACCOUNT });
    const check = buildReconcileCheck({
      ynabAccountId: ACCOUNT,
      provider: 'isracard',
      now: Date.parse(CHECKED_AT),
      window: { start: '2026-11-01', end: '2026-12-19' },
      balance: { basis: 'bill', expectedClearedMilli: null, balanceDate: null },
      ynabClearedMilli: await clearedBalance(),
      providerRows: Object.entries(purchases).map(([key, p]) =>
        providerTx({
          identifier: `${key}-7103`,
          date: p.date,
          amount: p.shekel,
          description: `Card 7103 ${key}`,
          billingDate: p.billingDate,
        })
      ),
      ynabRows: mapYnabTransactions(transactions),
      decisions: EMPTY_DECISION_LOOKUP,
      directives: new Map(),
      bills,
      today: '2026-12-19',
    });
    await writeReconcileCheck(check, path.join(root, ...CHECKS_DIR));
    return check;
  }

  /** What a page showing the bill of `expectedBillingDate` sends. */
  const confirmed = (
    expectedRows: number,
    expectedClearedBalance = -140_000,
    expectedBillingDate = LAST
  ) => ({
    expectedClearedBalance,
    checkedAt: CHECKED_AT,
    expectedRows,
    expectedBillingDate,
  });
  const clearedOf = (...keys: string[]) => keys.map((key) => fake.byId(`y-${key}`)?.cleared);

  it('reconciles a row imported after the check', async () => {
    seedPurchase('a');
    seedPurchase('later');
    const check = await storeCardCheck();
    expect(check.reconcileIds.map((r) => r.id)).not.toContain('y-b');
    expect(check.providerBalanceMilli).not.toBe(-140_000);
    seedPurchase('b');
    const reads = vi.spyOn(deps.client, 'getTransactions');

    const result = await commitReconcile(ACCOUNT, confirmed(2), deps);

    expect(result).toMatchObject({ reconciled: 2, clearedBalance: -140_000 });
    expect(clearedOf('a', 'b', 'later')).toEqual(['reconciled', 'reconciled', 'cleared']);
    // The comparison and the gate judge one read, of the whole history.
    expect(reads.mock.calls.map(([, options]) => options?.sinceDate)).toEqual([
      YNAB_FULL_HISTORY_SINCE,
    ]);
    expect(await recordOf()).toMatchObject({ billingDate: LAST, clearedBalanceMilli: -140_000 });
  });

  it('refuses when more rows would lock than were confirmed', async () => {
    seedPurchase('a');
    seedPurchase('b');
    await storeCardCheck();

    await expectRefused(
      commitReconcile(ACCOUNT, confirmed(1), deps),
      'billRowsChanged',
      BILL_CHANGED
    );
    expect(await recordOf()).toBeNull();
  });

  it('refuses a bill commit that names no count', async () => {
    seedPurchase('a');
    seedPurchase('b');
    await storeCardCheck();

    await expectRefused(
      commitReconcile(
        ACCOUNT,
        { expectedClearedBalance: -140_000, checkedAt: CHECKED_AT, expectedBillingDate: LAST },
        deps
      ),
      'billRowsChanged',
      BILL_CHANGED
    );
  });

  it('needs no count when no row is left to lock', async () => {
    seedPurchase('a');
    seedPurchase('b');
    await storeCardCheck();
    await commitReconcile(ACCOUNT, confirmed(2), deps);
    updateCalls = [];

    const again = await commitReconcile(
      ACCOUNT,
      { expectedClearedBalance: -140_000, checkedAt: CHECKED_AT, expectedBillingDate: LAST },
      deps
    );

    expect(again.reconciled).toBe(0);
    expect(updateCalls).toEqual([]);
  });

  it('refuses a bill commit that names no bill date', async () => {
    seedPurchase('a');
    seedPurchase('b');
    await storeCardCheck();

    await expectRefused(
      commitReconcile(
        ACCOUNT,
        { expectedClearedBalance: -140_000, checkedAt: CHECKED_AT, expectedRows: 2 },
        deps
      ),
      'expectedMismatch',
      OTHER_BILL
    );
  });

  it('an old page never locks the next bill, though the two bills are equal', async () => {
    // January's bill is ₪140 too, for one purchase.
    const january = { ...PURCHASES.later, shekel: -140 };
    seedPurchase('a');
    seedPurchase('b');
    fake.seed({
      id: 'y-later',
      account_id: ACCOUNT,
      date: january.date,
      amount: -140_000,
      payee_name: 'Card 7103 later',
      cleared: 'cleared',
    });
    await storeCardCheck(
      [
        providerBill({ billingDate: LAST, shekel: 140 }),
        providerBill({ billingDate: UP, shekel: 140 }),
      ],
      { ...PURCHASES, later: january }
    );
    expect((await commitReconcile(ACCOUNT, confirmed(2), deps)).reconciled).toBe(2);
    const record = await recordOf();
    expect(record?.billingDate).toBe(LAST);
    updateCalls = [];
    // December is paid: January's purchase and that payment, two rows again, now match.
    seedPayment('cleared');
    deps = { ...deps, now: () => NOW + 60_000 };

    await expectRefused(
      commitReconcile(ACCOUNT, confirmed(2), deps),
      'expectedMismatch',
      OTHER_BILL
    );
    expect(clearedOf('later', 'pay')).toEqual(['cleared', 'cleared']);
    expect(await recordOf()).toEqual(record);
    // The page that shows January commits those two rows.
    expect((await commitReconcile(ACCOUNT, confirmed(2, -140_000, UP), deps)).reconciled).toBe(2);
  });

  it('a retry after a partial run locks the rest', async () => {
    seedPurchase('a');
    seedPurchase('b');
    await storeCardCheck();
    const base = updateImpl;
    updateImpl = async (items) => {
      await base(items.filter((i) => i.id === 'y-a'));
      throw new Error(CREATE_TIMEOUT_MESSAGE);
    };
    const error = await refusal(commitReconcile(ACCOUNT, confirmed(2), deps));
    expect([error.status, error.body]).toEqual([502, { reconciled: 1, remaining: 1 }]);
    updateImpl = base;
    updateCalls = [];

    const result = await commitReconcile(ACCOUNT, confirmed(2), deps);

    expect(result.reconciled).toBe(1);
    expect(updateCalls).toEqual([[{ id: 'y-b', cleared: 'reconciled' }]]);
    expect(await recordOf()).toMatchObject({ billingDate: LAST });
  });

  it('a second click on the same page answers 200 and sends nothing', async () => {
    seedPurchase('a');
    seedPurchase('b');
    seedPurchase('later');
    await storeCardCheck();
    await commitReconcile(ACCOUNT, confirmed(2), deps);
    updateCalls = [];

    expect((await commitReconcile(ACCOUNT, confirmed(2), deps)).reconciled).toBe(0);
    expect(updateCalls).toEqual([]);
    expect(await recordOf()).toMatchObject({ billingDate: LAST });
  });

  it('expectedMismatch names the bill, not the balance, when another bill is now the match', async () => {
    seedPurchase('a');
    seedPurchase('b');
    seedPurchase('later');
    expect((await storeCardCheck()).bill?.billingDate).toBe(LAST);
    // The December bill's payment arrives, so the January bill is the one that matches now.
    seedPayment('cleared');

    await expectRefused(
      commitReconcile(ACCOUNT, confirmed(2), deps),
      'expectedMismatch',
      OTHER_BILL
    );
    // The page that shows the January bill, and its four rows, commits it.
    const result = await commitReconcile(ACCOUNT, confirmed(4, -25_000, UP), deps);
    expect(result).toMatchObject({ reconciled: 4, clearedBalance: -25_000 });
    expect(await recordOf()).toMatchObject({ billingDate: UP, clearedBalanceMilli: -25_000 });
  });

  it('expectedMismatch names the balance when the bill is the one shown but its amount is not', async () => {
    seedPurchase('a');
    seedPurchase('b');
    await storeCardCheck();

    await expectRefused(
      commitReconcile(ACCOUNT, confirmed(2, -139_000), deps),
      'expectedMismatch',
      EXPECTED
    );
    expect(await recordOf()).toBeNull();
  });

  it('sumMismatch: a row of the bill was set back to uncleared since the check', async () => {
    seedPurchase('a');
    seedPurchase('b');
    await storeCardCheck([providerBill({ billingDate: LAST, shekel: 140 })]);
    await fake.updateTransactions('b', [{ id: 'y-b', cleared: 'uncleared' }]);

    await expectRefused(commitReconcile(ACCOUNT, confirmed(2), deps), 'sumMismatch', BILL_SUM);
    expect(await recordOf()).toBeNull();
  });

  it('expectedMismatch: a changed row makes the newest bill the one compared', async () => {
    seedPurchase('a');
    seedPurchase('b');
    seedPurchase('later');
    await storeCardCheck();
    await fake.updateTransactions('b', [{ id: 'y-b', cleared: 'uncleared' }]);

    await expectRefused(
      commitReconcile(ACCOUNT, confirmed(2), deps),
      'expectedMismatch',
      OTHER_BILL
    );
    expect(await recordOf()).toBeNull();
  });

  it('noBalance: the card gave no bill, before the balance on screen is compared', async () => {
    seedPurchase('a');
    await storeCardCheck([]);

    await expectRefused(commitReconcile(ACCOUNT, confirmed(0, 1), deps), 'noBalance', NO_BALANCE);
  });

  it('paymentNotCleared until the payment that arrived is marked cleared, then locks it', async () => {
    seedPurchase('a');
    seedPurchase('b');
    seedPurchase('later');
    await storeCardCheck();
    seedPayment('uncleared');
    // The payment counts as a row to lock, so a page that did not show it is refused for that.
    await expectRefused(
      commitReconcile(ACCOUNT, confirmed(3, -25_000, UP), deps),
      'billRowsChanged',
      BILL_CHANGED
    );
    await expectRefused(
      commitReconcile(ACCOUNT, confirmed(4, -25_000, UP), deps),
      'paymentNotCleared',
      PAYMENT_FIRST
    );

    // The payment is on no stored list: only the comparison made now names it.
    expect(
      await changeCleared(
        ACCOUNT,
        { transactionIds: ['y-pay'], cleared: 'cleared', checkedAt: CHECKED_AT },
        deps
      )
    ).toEqual({ changed: 1 });
    expect((await commitReconcile(ACCOUNT, confirmed(4, -25_000, UP), deps)).reconciled).toBe(4);
    expect(clearedOf('a', 'b', 'later', 'pay')).toEqual(Array(4).fill('reconciled'));
  });

  it('matches through the ledger as it is now, read from the project by default', async () => {
    seedPurchase('a');
    // The person entered it 11 days after the bank's date: only the ledger pairs the two.
    seedPurchase('b', 'cleared', '2026-12-12');
    await storeCardCheck([providerBill({ billingDate: LAST, shekel: 140 })]);
    const { loadDecisions: _default, ...withDefaults } = deps;
    await expectRefused(
      commitReconcile(ACCOUNT, confirmed(2), withDefaults),
      'sumMismatch',
      BILL_SUM
    );
    await fs.mkdir(path.join(root, 'data'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'data', DECISIONS_FILE),
      JSON.stringify(
        decisionStore([
          syncDecision({
            ynabAccountId: ACCOUNT,
            providerKey: `b-7103|${PURCHASES.b.date}`,
            ynabTransactionId: 'y-b',
            at: CHECKED_AT,
          }),
        ])
      )
    );

    expect((await commitReconcile(ACCOUNT, confirmed(2), withDefaults)).reconciled).toBe(2);
  });
});

describe('changeCleared compares the check again', () => {
  const bank = providerTx({
    identifier: 'c-7101',
    date: '2026-12-08',
    amount: -12.5,
    description: 'Corner Cafe',
  });
  const seedCafe = (cleared: 'cleared' | 'uncleared', amount = -12_500): void => {
    fake.seed({
      id: 'y-cafe',
      account_id: ACCOUNT,
      date: '2026-12-08',
      amount,
      payee_name: 'Corner Cafe',
      cleared,
    });
  };
  const storeCafeCheck = (over: Partial<ReconcileCheck>): Promise<ReconcileCheck> =>
    storeCheck({
      window: { start: '2026-12-01', end: '2026-12-19' },
      providerBalanceMilli: -12_500,
      source: { rows: [bank], directives: [{ kind: 'regular' }] },
      ...over,
    });
  const change = (cleared: 'cleared' | 'uncleared') =>
    changeCleared(ACCOUNT, { transactionIds: ['y-cafe'], cleared, checkedAt: CHECKED_AT }, deps);

  it('accepts a row listed only since the check', async () => {
    seedRow('r1', 'reconciled');
    await storeCafeCheck({
      atSourceNotInYnab: [{ date: '2026-12-08', amountMilli: -12_500, payee: 'Corner Cafe' }],
    });
    // Imported after the check, and still uncleared.
    seedCafe('uncleared');
    const reads = vi.spyOn(deps.client, 'getTransactions');

    expect(await change('cleared')).toEqual({ changed: 1 });
    expect(fake.byId('y-cafe')?.cleared).toBe('cleared');
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('matches the rows of a card check stored without its bills again, keeping its payments', async () => {
    fake.seed({
      id: 'y-pay',
      account_id: ACCOUNT,
      date: '2026-12-05',
      amount: 5_000,
      payee_name: 'Transfer : Checking',
      cleared: 'uncleared',
    });
    await storeCafeCheck({
      provider: 'isracard',
      basis: 'bill',
      bill: { billingDate: '2026-12-12', amountMilli: 12_500, upToMilli: -17_500 },
      paymentsToClear: [
        { id: 'y-pay', date: '2026-12-05', amountMilli: 5_000, payee: 'Transfer : Checking' },
      ],
    });
    // Imported after the check, so only the lists matched now name it.
    seedCafe('uncleared');

    expect(
      await changeCleared(
        ACCOUNT,
        { transactionIds: ['y-cafe', 'y-pay'], cleared: 'cleared', checkedAt: CHECKED_AT },
        deps
      )
    ).toEqual({ changed: 2 });
  });

  it('refuses a row no longer listed', async () => {
    // Listed at the check for its amount, which the person has since put right in YNAB.
    seedCafe('cleared');
    await storeCafeCheck({
      clearedInYnabNotAtSource: [
        { ynabId: 'y-cafe', date: '2026-12-08', amountMilli: -21_500, payee: 'Corner Cafe' },
      ],
    });

    await expectRefused(change('uncleared'), 'notInCheck', ROW_CHANGED);
    expect(fake.byId('y-cafe')?.cleared).toBe('cleared');
  });
});
