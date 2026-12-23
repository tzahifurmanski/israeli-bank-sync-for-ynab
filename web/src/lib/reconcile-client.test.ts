import { afterEach, describe, it, expect, vi } from 'vitest';
import { reconcileCheck } from '@sync/test-support';
import {
  differingRows,
  parseReconcileViews,
  postClearedChange,
  loadReconcile,
  postReconcile,
} from './reconcile-client';

const view = (over: Record<string, unknown> = {}) => ({
  ynabAccountId: 'acct-1',
  ynabAccountName: 'Visa 7101',
  provider: 'max',
  state: 'reconciled',
  differenceMilli: 0,
  liveClearedMilli: -5_000,
  lastReconciledAt: null,
  reconciledAt: null,
  billingDate: null,
  bill: null,
  billCandidates: [],
  laterBillCleared: 0,
  laterBillReconciled: 0,
  reconcileCount: 0,
  paymentsNotCleared: 0,
  check: reconcileCheck(),
  ...over,
});

describe('parseReconcileViews', () => {
  it('keeps a view whose state is reconciled, with a string or null reconciledAt', () => {
    expect(
      parseReconcileViews({ accounts: [view({ reconciledAt: '2026-12-12T10:00:00.000Z' })] })
    ).toHaveLength(1);
    expect(parseReconcileViews({ accounts: [view({ reconciledAt: null })] })).toHaveLength(1);
  });

  it('drops a view with a mistyped reconciledAt or an unknown state', () => {
    expect(parseReconcileViews({ accounts: [view({ reconciledAt: 5 })] })).toEqual([]);
    expect(parseReconcileViews({ accounts: [view({ state: 'done' })] })).toEqual([]);
  });
});

describe('parseReconcileViews, a check a sync saved', () => {
  const parsed = (over: Record<string, unknown>) => parseReconcileViews({ accounts: [view(over)] });

  it('keeps a view that waits for review', () => {
    expect(parsed({ state: 'waitingReview', differenceMilli: null })[0]?.state).toBe(
      'waitingReview'
    );
  });

  it('keeps savedBy sync and refuses any other value of it', () => {
    expect(parsed({ check: reconcileCheck({ savedBy: 'sync' }) })[0]?.check?.savedBy).toBe('sync');
    for (const savedBy of ['check', '', null, true]) {
      expect(parsed({ check: { ...reconcileCheck(), savedBy } })).toEqual([]);
    }
  });

  it.each([
    'notCompared',
    'listsNotCompared',
    'readFailed',
    'laterSync',
    'shortWindow',
    'waitingRows',
  ])('keeps %s when it is a boolean or absent, and refuses another type', (field) => {
    expect(parsed({ [field]: true })[0]).toHaveProperty(field, true);
    expect(parsed({})).toHaveLength(1);
    expect(parsed({ [field]: 'yes' })).toEqual([]);
    expect(parsed({ [field]: null })).toEqual([]);
  });
});

describe('parseReconcileViews, reconciledAt is required', () => {
  it('drops a view with no reconciledAt, because the server always sends one', () => {
    const { reconciledAt: _omit, ...without } = view();
    expect(parseReconcileViews({ accounts: [without] })).toEqual([]);
  });
});

describe('parseReconcileViews, the payments to clear', () => {
  it('keeps a check that lists a payment to clear, with its fields', () => {
    const pay = { id: 'p1', date: '2026-12-01', amountMilli: 5_000, payee: 'Transfer : Bank' };
    const parsed = parseReconcileViews({
      accounts: [
        view({
          check: reconcileCheck({
            basis: 'bill',
            providerBalanceMilli: null,
            paymentsToClear: [pay],
          }),
        }),
      ],
    });
    expect(parsed[0]?.check?.paymentsToClear).toEqual([pay]);
  });
});

describe('parseReconcileViews, the bill fields (decision 0163)', () => {
  const BILL = { billingDate: '2026-12-12', amountMilli: 1_200_000, upToMilli: -1_200_000 };
  const billView = (over: Record<string, unknown> = {}) =>
    view({
      provider: 'isracard',
      billingDate: BILL.billingDate,
      bill: BILL,
      billCandidates: [
        { ...BILL, pendingPaymentsMilli: 0 },
        {
          billingDate: '2026-11-12',
          amountMilli: 1,
          upToMilli: null,
          pendingPaymentsMilli: 0,
          skipped: 'foreignCurrency',
        },
      ],
      laterBillCleared: 2,
      laterBillReconciled: 1,
      reconcileCount: 0,
      paymentsNotCleared: 1,
      check: reconcileCheck({ basis: 'bill', providerBalanceMilli: null, bill: BILL }),
      ...over,
    });

  it('keeps a bill view of the right shape', () => {
    expect(parseReconcileViews({ accounts: [billView()] })).toHaveLength(1);
  });

  it.each([
    ['billingDate', 5],
    ['billingDate', undefined],
    ['bill', { billingDate: '2026-12-12', amountMilli: '1200', upToMilli: 0 }],
    ['bill', { billingDate: '2026-12-12', amountMilli: 1 }],
    ['bill', 'yes'],
    ['billCandidates', null],
    [
      'billCandidates',
      [{ billingDate: '2026-12-12', amountMilli: 1, upToMilli: 'x', pendingPaymentsMilli: 0 }],
    ],
    [
      'billCandidates',
      [
        {
          billingDate: '2026-12-12',
          amountMilli: 1,
          upToMilli: 0,
          pendingPaymentsMilli: 0,
          skipped: 'x',
        },
      ],
    ],
    ['billCandidates', [{ amountMilli: 1, upToMilli: 0, pendingPaymentsMilli: 0 }]],
    ['billCandidates', [{ billingDate: '2026-12-12', amountMilli: 1, upToMilli: 0 }]],
    [
      'billCandidates',
      [{ billingDate: '2026-12-12', amountMilli: 1, upToMilli: 0, pendingPaymentsMilli: '0' }],
    ],
    ['laterBillCleared', '2'],
    ['laterBillCleared', undefined],
    ['laterBillReconciled', null],
    ['laterBillReconciled', undefined],
    ['reconcileCount', '2'],
    ['reconcileCount', undefined],
    ['paymentsNotCleared', '1'],
    ['paymentsNotCleared', undefined],
  ])('drops a view whose %s is %j', (key, value) => {
    expect(parseReconcileViews({ accounts: [billView({ [key]: value })] })).toEqual([]);
  });

  it.each([
    ['bill', { billingDate: 5, amountMilli: 1, upToMilli: 0 }],
    ['billCandidates', 'none'],
    ['laterBillCleared', '0'],
    ['paymentsNotCleared', null],
    ['paymentsToClear', undefined],
    ['paymentsToClear', 'pay'],
    ['paymentsToClear', [{ id: 'p', date: '2026-12-01', amountMilli: '5', payee: 'x' }]],
    ['paymentsToClear', [{ date: '2026-12-01', amountMilli: 5, payee: 'x' }]],
  ])("drops a view whose check's %s is %j", (key, value) => {
    const check = {
      ...reconcileCheck({ basis: 'bill', providerBalanceMilli: null }),
      [key]: value,
    };
    expect(parseReconcileViews({ accounts: [billView({ check })] })).toEqual([]);
  });
});

const row = (ynabId: string | undefined, amountMilli = -1_000) => ({
  ...(ynabId ? { ynabId } : {}),
  date: '2026-05-10',
  amountMilli,
  payee: 'Cafe Alex',
});

describe('differingRows', () => {
  it('counts the bank-only, YNAB-only and pending lists, not the done-at-bank list', () => {
    const check = reconcileCheck({
      atSourceNotInYnab: [row(undefined)],
      clearedInYnabNotAtSource: [row('a')],
      pendingAtSource: [row('b')],
      completedAtSourceUnclearedInYnab: [row('c')],
    });
    expect(differingRows(check, new Set())).toBe(3);
  });

  it('counts a pendingAtSource row, and leaves out an id changed during the visit', () => {
    const check = reconcileCheck({
      pendingAtSource: [row('b')],
      clearedInYnabNotAtSource: [row('a')],
    });
    expect(differingRows(check, new Set(['b']))).toBe(1);
    expect(differingRows(check, new Set(['a', 'b']))).toBe(0);
  });
});

describe('differingRows: ₪0 rows', () => {
  it('does not count a ₪0 row in any list, and still counts a non-zero one', () => {
    const check = reconcileCheck({
      atSourceNotInYnab: [row(undefined, 0), row('x', 0)],
      clearedInYnabNotAtSource: [row('a', 0)],
      pendingAtSource: [row('b', 0)],
    });
    expect(differingRows(check, new Set())).toBe(0);
    const mixed = reconcileCheck({ atSourceNotInYnab: [row(undefined, 0), row(undefined, -300)] });
    expect(differingRows(mixed, new Set())).toBe(1);
  });
});

describe('loadReconcile', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads every account, or the one it is asked for with its id encoded', async () => {
    const fn = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ accounts: [] }) }));
    vi.stubGlobal('fetch', fn);

    await loadReconcile();
    await loadReconcile('a/b&c');

    expect((fn.mock.calls as unknown as [string][]).map(([url]) => url)).toEqual([
      '/api/reconcile',
      '/api/reconcile?accountId=a%2Fb%26c',
    ]);
  });
});

describe('postReconcile and postClearedChange', () => {
  afterEach(() => vi.unstubAllGlobals());
  const stub = (status: number, body: unknown) => {
    const fn = vi.fn(async () => ({ ok: status < 300, status, json: async () => body }));
    vi.stubGlobal('fetch', fn);
    return fn;
  };

  it('posts the balance and checkedAt to the encoded account path', async () => {
    const fn = stub(200, { reconciled: 4, reconciledAt: 'x', clearedBalance: 1 });
    expect(await postReconcile('a/b', -5_000, 'T')).toEqual({ ok: true, reconciled: 4 });
    const [url, init] = fn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/reconcile/a%2Fb');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      expectedClearedBalance: -5_000,
      checkedAt: 'T',
    });
  });

  it('posts the rows and the bill a card confirmed, flat, zero rows included', async () => {
    const fn = stub(200, { reconciled: 3 });
    const expectedBillingDate = '2026-12-12';
    await postReconcile('acct-1', -5_000, 'T', { expectedRows: 3, expectedBillingDate });
    await postReconcile('acct-1', -5_000, 'T', { expectedRows: 0, expectedBillingDate });
    const sent = { expectedClearedBalance: -5_000, checkedAt: 'T', expectedBillingDate };
    expect(
      (fn.mock.calls as unknown as [string, RequestInit][]).map(
        ([, init]) => JSON.parse(init.body as string) as unknown
      )
    ).toEqual([
      { ...sent, expectedRows: 3 },
      { ...sent, expectedRows: 0 },
    ]);
  });

  it('posts the ids and the target to /cleared', async () => {
    const fn = stub(200, { changed: 1 });
    expect(await postClearedChange('acct-1', ['t1'], 'uncleared', 'T')).toEqual({
      ok: true,
      changed: 1,
    });
    const [url, init] = fn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/reconcile/acct-1/cleared');
    expect(JSON.parse(init.body as string)).toEqual({
      transactionIds: ['t1'],
      cleared: 'uncleared',
      checkedAt: 'T',
    });
  });

  it("returns the route's error text, or 'Could not reach the app.'", async () => {
    stub(409, { error: 'This check is old.' });
    expect(await postReconcile('a', 1, 'T')).toEqual({
      ok: false,
      error: 'This check is old.',
      status: 409,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('down');
      })
    );
    expect(await postClearedChange('a', ['x'], 'cleared', 'T')).toEqual({
      ok: false,
      error: 'Could not reach the app.',
      status: 0,
    });
  });
});
