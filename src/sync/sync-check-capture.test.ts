/**
 * The bank's half of a balance check, kept while a sync fetches: the sync's own rows never
 * change, and the check gets what a card's last window kept. The library's own fetch and filter
 * code is driven in `sync-check-capture.library.test.ts`; here the lane's fetch is a script.
 */
import { splitDateRange, maxMonthsForProvider } from './sync-windows.js';
import { captureForCheck, type CheckCapture } from './sync-check-capture.js';
import type { LaneContext, ScrapedWindow } from './sync-cli-core.js';
import type { AccountSyncInput } from './run-account-sync.js';
import type { ProviderTransaction, ResolvedRowDirective } from './types.js';
import {
  accountInput,
  itemAt,
  offCycleDebit,
  providerBill,
  providerTx,
  workerLogRecorder,
  type WorkerLogged,
} from './test-support/index.js';

/** Today is 2026-12-23 in Israel. */
const NOW = Date.parse('2026-12-23T10:00:00.000Z');
const START = '2026-11-24';
const TODAY = '2026-12-23';

const isracard = accountInput({
  provider: 'isracard',
  itemName: 'Isracard-A',
  providerAccountNumber: '7101',
  startDate: START,
});
const hapoalim = accountInput({ provider: 'hapoalim', startDate: START });

type FetchCall = Parameters<LaneContext['fetchWindow']>;

/** A capture over a lane that answers each fetch with the next window and records its arguments. */
function capture(
  acct: AccountSyncInput,
  windows: ScrapedWindow[],
  over: {
    ynabClearedMilli?: number | undefined;
    classify?: (provider: string, rows: ProviderTransaction[]) => ResolvedRowDirective[];
  } = {}
): { capture: CheckCapture; calls: FetchCall[]; logged: WorkerLogged[] } {
  const queue = [...windows];
  const calls: FetchCall[] = [];
  const { log, logged } = workerLogRecorder();
  return {
    calls,
    logged,
    capture: captureForCheck({
      acct,
      now: NOW,
      ynabClearedMilli: 'ynabClearedMilli' in over ? over.ynabClearedMilli : -70_000,
      fetchWindow: (...args) => {
        calls.push(args);
        const next = queue.shift();
        return next ? Promise.resolve(next) : Promise.reject(new Error('unexpected fetch'));
      },
      classify: over.classify ?? ((_provider, rows) => rows.map(() => ({ kind: 'regular' }))),
      log,
    }),
  };
}

const row = (
  identifier: string,
  date: string,
  over: Partial<ProviderTransaction> = {}
): ProviderTransaction =>
  providerTx({ identifier, date, description: `Shop ${identifier}`, ...over });

const { identifier: _none, ...PENDING } = row('pending', '2026-12-22', { pending: true });
/** What a card's last window holds when every row is kept, out of date order as a bank gives it. */
const KEPT = [
  row('before', '2026-11-23', { billingDate: '2026-12-10' }),
  row('end', TODAY, { billingDate: '2027-01-10' }),
  row('after', '2026-12-24', { billingDate: '2027-01-10' }),
  PENDING,
  row('start', START, { billingDate: '2026-12-10' }),
  row('later', '2027-01-05', { billingDate: '2027-01-10' }),
];
const BILLS = [providerBill({ billingDate: '2027-01-10', shekel: 300 })];
const DEBITS = [offCycleDebit()];

describe('what the sync gets', () => {
  it("a card's rows on both edges and between, in the bank's order, without billingDate", async () => {
    const { capture: c } = capture(isracard, [{ rows: KEPT, bills: BILLS }]);

    expect(await c.fetchWindow(isracard, START, TODAY)).toStrictEqual([
      row('end', TODAY),
      PENDING,
      row('start', START),
    ]);
  });

  it('records how many rows after the end it left out, as a plain fetch does', async () => {
    const { capture: c, logged } = capture(isracard, [{ rows: KEPT, bills: BILLS }]);
    await c.fetchWindow(isracard, START, TODAY);

    expect(logged).toEqual([
      {
        event: 'bank.rows_after_window',
        fields: {
          msg: '[sync] isracard: left out 2 row(s) dated after the window',
          provider: 'isracard',
          accountId: 'acct-1',
          attrs: { count: 2 },
        },
      },
    ]);
  });

  it('records nothing when no row is after the end', async () => {
    const { capture: c, logged } = capture(isracard, [{ rows: KEPT.slice(0, 2), bills: [] }]);
    await c.fetchWindow(isracard, START, TODAY);

    expect(logged).toEqual([]);
  });

  it("a bank's rows exactly as they were fetched", async () => {
    const rows = [row('before', '2026-11-23'), row('end', TODAY)];
    const { capture: c, logged } = capture(hapoalim, [{ rows, balance: 1 }]);

    expect(await c.fetchWindow(hapoalim, START, TODAY)).toBe(rows);
    expect(logged).toEqual([]);
  });

  it('passes a failed fetch on, and has no check after it', async () => {
    const { capture: c } = capture(isracard, []);

    await expect(c.fetchWindow(isracard, START, TODAY)).rejects.toThrow('unexpected fetch');
    expect(c.check()).toBeNull();
  });
});

describe('what the bank is asked for', () => {
  it("keeps every row only in a card's last window, with the dates it asked for", async () => {
    const windows = splitDateRange('2026-08-24', undefined, maxMonthsForProvider('isracard'), NOW);
    expect(windows).toEqual([
      { start: '2026-08-24', end: '2026-11-23' },
      { start: START, end: TODAY },
    ]);
    const { capture: c, calls } = capture(isracard, [{ rows: [] }, { rows: [], bills: [] }]);
    for (const w of windows) await c.fetchWindow(isracard, w.start, w.end);

    expect(calls).toStrictEqual([
      [isracard, '2026-08-24', '2026-11-23'],
      [isracard, START, TODAY, { keepAllRows: true }],
    ]);
  });

  it.each(['hapoalim', 'oneZero', 'max'])('does not keep every row for %s', async (provider) => {
    const acct = accountInput({ provider });
    const { capture: c, calls } = capture(acct, [{ rows: [] }]);
    await c.fetchWindow(acct, START, TODAY);

    expect(calls).toStrictEqual([[acct, START, TODAY]]);
  });

  it("does not keep every row in a card's window that ended before today", async () => {
    const { capture: c, calls } = capture(isracard, [{ rows: [] }]);
    await c.fetchWindow(isracard, START, '2026-12-22');

    expect(calls).toStrictEqual([[isracard, START, '2026-12-22']]);
  });
});

describe("a card's check", () => {
  it('keeps every row and the bills for the check', async () => {
    const { capture: c } = capture(isracard, [
      { rows: KEPT, bills: BILLS, offCycleDebits: DEBITS },
    ]);
    await c.fetchWindow(isracard, START, TODAY);

    expect(c.check()).toMatchObject({
      savedBy: 'sync',
      ynabAccountId: 'acct-1',
      provider: 'isracard',
      checkedAt: '2026-12-23T10:00:00.000Z',
      window: { start: START, end: TODAY },
      basis: 'bill',
      providerBalanceMilli: null,
      ynabClearedAtCheck: -70_000,
    });
    expect(c.check()?.source).toEqual({
      rows: KEPT,
      directives: KEPT.map(() => ({ kind: 'regular' })),
      bills: BILLS,
      offCycleDebits: DEBITS,
    });
  });

  it('holds its last window alone', async () => {
    const { capture: c } = capture(isracard, [
      { rows: [row('old', '2026-10-01')] },
      { rows: KEPT, bills: BILLS },
    ]);
    await c.fetchWindow(isracard, '2026-08-24', '2026-11-23');
    await c.fetchWindow(isracard, START, TODAY);

    expect(c.check()?.window).toEqual({ start: START, end: TODAY });
    expect(c.check()?.source?.rows).toEqual(KEPT);
  });
});

describe("a bank's check", () => {
  const first: ScrapedWindow = {
    rows: [row('a', '2026-05-24'), row('edge', '2026-11-23')],
    balance: 1,
    balanceDate: '2026-11-22T22:00:00.000Z',
  };
  const second: ScrapedWindow = {
    rows: [row('edge', '2026-11-23'), row('b', '2026-12-01')],
    balance: 1234.56,
    balanceDate: '2026-12-22T22:00:00.000Z',
  };
  const both = async (): Promise<CheckCapture> => {
    const { capture: c } = capture(hapoalim, [first, second]);
    await c.fetchWindow(hapoalim, '2026-05-24', '2026-11-23');
    await c.fetchWindow(hapoalim, START, TODAY);
    return c;
  };

  it('takes a bank balance from the last window', async () => {
    expect((await both()).check()).toMatchObject({
      basis: 'bankBalance',
      providerBalanceMilli: 1_234_560,
      balanceDate: '2026-12-23',
      window: { start: '2026-05-24', end: TODAY },
    });
  });

  it('drops a row repeated across windows', async () => {
    const source = (await both()).check()?.source;

    expect(source?.rows.map((r) => r.identifier)).toEqual(['a', 'edge', 'b']);
    expect(source).not.toHaveProperty('bills');
  });
});

it("stores each row's rule directive beside it", async () => {
  const skip: ResolvedRowDirective = { kind: 'skip', reason: 'a rule' };
  const { capture: c } = capture(isracard, [{ rows: KEPT, bills: [] }], {
    classify: (provider, rows) =>
      rows.map((r) =>
        provider === 'isracard' && r.identifier === 'after' ? skip : { kind: 'regular' }
      ),
  });
  await c.fetchWindow(isracard, START, TODAY);

  expect(itemAt(c.check()?.source?.directives ?? [], 2)).toEqual(skip);
});

describe('no check', () => {
  it('before anything was fetched', () => {
    expect(capture(isracard, []).capture.check()).toBeNull();
  });

  it.each([isracard, hapoalim])('has no check when no window ended today', async (acct) => {
    const { capture: c } = capture(acct, [{ rows: [], balance: 1 }]);
    await c.fetchWindow(acct, START, '2026-12-22');

    expect(c.check()).toBeNull();
  });

  it.each([undefined, Number.NaN])(
    'when the cleared balance is %s, not a number',
    async (ynabClearedMilli) => {
      const { capture: c } = capture(hapoalim, [{ rows: [], balance: 1 }], { ynabClearedMilli });
      await c.fetchWindow(hapoalim, START, TODAY);

      expect(c.check()).toBeNull();
    }
  );

  it.each([
    ['a bank', 'hapoalim', {}],
    ['a bank whose balance is not a number', 'oneZero', { balance: Number.NaN }],
    ['Max', 'max', {}],
    ['a card with no bill list', 'isracard', {}],
    ['a card with a balance but no bill list', 'visaCal', { balance: 1 }],
  ])('when the sign-in gave no balance: %s', async (_name, provider, answer) => {
    const acct = accountInput({ provider });
    const { capture: c } = capture(acct, [{ rows: [row('end', TODAY)], ...answer }]);
    await c.fetchWindow(acct, START, TODAY);

    expect(c.check()).toBeNull();
  });

  it.each(['isracard', 'amex', 'visaCal'])(
    'is not the answer to an empty bill list: %s has a check',
    async (provider) => {
      const acct = accountInput({ provider });
      const { capture: c } = capture(acct, [{ rows: [], bills: [] }]);
      await c.fetchWindow(acct, START, TODAY);

      expect(c.check()?.source?.bills).toEqual([]);
    }
  );

  it.each(['hapoalim', 'max'])('is not the answer to a balance of 0: %s', async (provider) => {
    const acct = accountInput({ provider });
    const { capture: c } = capture(acct, [{ rows: [], balance: 0 }]);
    await c.fetchWindow(acct, START, TODAY);

    expect(c.check()?.providerBalanceMilli).toBe(0);
  });

  it('for a provider the app does not sync', async () => {
    const acct = accountInput({ provider: 'leumi' });
    const { capture: c } = capture(acct, [{ rows: [], balance: 1 }]);
    await c.fetchWindow(acct, START, TODAY);

    expect(c.check()).toBeNull();
  });
});
