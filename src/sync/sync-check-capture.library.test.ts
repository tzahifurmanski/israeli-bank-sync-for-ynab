/**
 * A sync's card rows with and without the capture, through the real scraper library (its Visa Cal
 * and Isracard fetch, its month list and its date filter), the real `ScraperClient` and the real
 * lane. Only the browser page, the login, the pauses and the banks' answers are stand-ins, so what
 * a kept-rows fetch asks for and returns is the library's own doing, not a fake's assumption.
 */
import { jest } from '@jest/globals';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ScraperClient } from '../../mcp-servers/israeli-banks/src/scraper-client.js';
import { NO_SPAN } from './sync-timings.js';
import { runInLanes } from './sync-cli-core.js';
import { captureForCheck } from './sync-check-capture.js';
import type { ReconcileCheck } from './reconcile-check.js';
import type { AccountSyncInput } from './run-account-sync.js';
import type { ProviderTransaction } from './types.js';
import {
  accountInput,
  jobDeps,
  jobSpec,
  workerLogRecorder,
  type WorkerLogged,
} from './test-support/index.js';

const load = createRequire(path.resolve('package.json'));
const libraryModule = <T>(file: string): T => load(`israeli-bank-scrapers/lib/${file}`) as T;
type Stubs = Record<string, unknown>;
const { BaseScraperWithBrowser } = libraryModule<{ BaseScraperWithBrowser: { prototype: Stubs } }>(
  'scrapers/base-scraper-with-browser.js'
);
const VisaCal = libraryModule<{ default: { prototype: Stubs } }>('scrapers/visa-cal.js').default;
const Isracard = libraryModule<{ default: { prototype: Stubs } }>(
  'scrapers/base-isracard-amex.js'
).default;
const waiting = libraryModule<Stubs>('helpers/waiting.js');

/** Every request the scraper sent, each with its body: which months it asked for shows here. */
let requests: string[] = [];
/** The bank's rows by billing month (`2026-12`), as that bank words them. */
let months: Record<string, { rows?: Stubs[]; immediate?: Stubs[] }> = {};
let pending: Stubs[] = [];

function calAnswer(url: string, body: { month?: string; year?: string }): unknown {
  if (url.includes('GetFrameStatus')) {
    const frame = { cardUniqueId: 'c1', nextTotalDebit: 100, nextDebitDate: '2027-01-10T00:00:00' };
    return { result: { bankIssuedCards: { cardLevelFrames: [frame] } } };
  }
  if (url.includes('getClearanceRequests')) {
    return { statusCode: 1, result: { cardsList: [{ authDetalisList: pending }] } };
  }
  const month = months[`${body.year}-${String(body.month).padStart(2, '0')}`] ?? {};
  const bankAccount = {
    debitDates: [{ transactions: month.rows ?? [] }],
    immidiateDebits: { debitDays: [{ transactions: month.immediate ?? [] }] },
  };
  return { statusCode: 1, result: { bankAccounts: [bankAccount] } };
}

function isracardAnswer(url: string): unknown {
  const query = new URL(url).searchParams;
  if (query.get('reqName') === 'DashboardMonth') {
    const [year, month] = String(query.get('billingDate')).split('-');
    const card = { cardIndex: '0', cardNumber: '7102', billingSumSekel: '100' };
    const cardsCharges = [{ ...card, billingDate: `10/${month}/${year}` }];
    return { Header: { Status: '1' }, DashboardMonthBean: { cardsCharges } };
  }
  const rows = months[`${query.get('year')}-${query.get('month')}`]?.rows ?? [];
  return {
    Header: { Status: '1' },
    CardsTransactionsListBean: { Index0: { CurrentCardTransactions: [{ txnIsrael: rows }] } },
  };
}

const page = {
  setCacheEnabled: () => Promise.resolve(),
  setDefaultTimeout: () => undefined,
  setViewport: () => Promise.resolve(),
  on: () => undefined,
  close: () => Promise.resolve(),
  evaluate: (_fn: unknown, url: string): Promise<[string, number]> => {
    requests.push(url);
    return Promise.resolve([JSON.stringify(isracardAnswer(url)), 200]);
  },
};

beforeAll(() => {
  const signedIn = (): Promise<unknown> => Promise.resolve({ success: true });
  BaseScraperWithBrowser.prototype['initializePage'] = () => Promise.resolve(page);
  BaseScraperWithBrowser.prototype['login'] = signedIn;
  Isracard.prototype['login'] = signedIn;
  VisaCal.prototype['getCards'] = () =>
    Promise.resolve([{ cardUniqueId: 'c1', last4Digits: '7101' }]);
  VisaCal.prototype['getAuthorizationHeader'] = () => Promise.resolve('invented');
  waiting['randomDelay'] = () => Promise.resolve();
  // Cal's requests go through the global fetch: nothing here can reach a network.
  jest.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
    if (typeof url !== 'string' || typeof init?.body !== 'string') {
      throw new Error('unexpected request');
    }
    requests.push(`${url} ${init.body}`);
    const answer = calAnswer(url, JSON.parse(init.body) as Record<string, string>);
    return Promise.resolve(new Response(JSON.stringify(answer)));
  });
  // The library says, once per unreadable date, that it cannot read it.
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterAll(() => jest.restoreAllMocks());

const cal = (
  id: string,
  bought: string,
  billed: string | undefined,
  payment?: { curPaymentNum: number; numOfPayments: number }
): Stubs => ({
  ...(billed === undefined ? {} : { trnIntId: id, debCrdDate: `${billed}T00:00:00` }),
  trnPurchaseDate: bought,
  trnAmt: 50,
  amtBeforeConvAndIndex: 50,
  trnTypeCode: payment ? '8' : '5',
  trnCurrencySymbol: 'ILS',
  debCrdCurrencySymbol: 'ILS',
  merchantName: id,
  transTypeCommentDetails: [],
  branchCodeDesc: 'Shops',
  ...payment,
});

const isra = (voucher: number, name: string, bought: string, moreInfo = ''): Stubs => ({
  dealSumType: '0',
  voucherNumberRatz: String(voucher),
  fullPurchaseDate: bought,
  dealSum: 50,
  paymentSum: 50,
  currencyId: 'NIS',
  fullSupplierNameHeb: name,
  moreInfo,
});

interface Synced {
  rows: ProviderTransaction[];
  requests: string[];
  logged: WorkerLogged[];
  check: ReconcileCheck | null;
}

/** One window of a sync, fetched as a sync does today or through the capture. */
async function sync(
  acct: AccountSyncInput,
  window: { start: string; end: string },
  now: number,
  how: 'plain' | 'captured'
): Promise<Synced> {
  requests = [];
  const { log, logged } = workerLogRecorder();
  const client = new ScraperClient({
    credentials: {
      CAL: { username: 'invented', password: 'invented' },
      Isracard: { id: '000000018', card6Digits: '710271', password: 'invented' },
    },
  });
  let rows: ProviderTransaction[] | undefined;
  let check: ReconcileCheck | null = null;
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
  try {
    await runInLanes(
      jobSpec({ accounts: [acct] }),
      jobDeps({ scraperFor: () => client, log, now: () => now }),
      () => undefined,
      NO_SPAN,
      async (a, ctx) => {
        if (how === 'plain') {
          rows = (await ctx.fetchWindow(a, window.start, window.end)).rows;
          return;
        }
        const capture = captureForCheck({
          acct: a,
          now,
          ynabClearedMilli: 0,
          fetchWindow: ctx.fetchWindow,
          classify: (_provider, all) => all.map(() => ({ kind: 'regular' })),
          log,
        });
        rows = await capture.fetchWindow(a, window.start, window.end);
        check = capture.check();
      },
      { loginOutcomes: new Map() }
    );
  } finally {
    clock.mockRestore();
  }
  if (rows === undefined) {
    // The lane turns a failed account into a record: this test wants the failure itself.
    throw logged.find((l) => l.event === 'worker.account_failed')?.fields.error;
  }
  return { rows, requests, logged, check };
}

const of = (run: Synced, event: string): unknown[] =>
  run.logged.filter((l) => l.event === event).map((l) => l.fields);
const named = (rows: readonly ProviderTransaction[] | undefined): string[] =>
  (rows ?? []).map((r) => `${r.description} ${r.date}`);

const CARDS = [
  {
    name: 'Visa Cal',
    acct: accountInput({ provider: 'visaCal', providerAccountNumber: '7101' }),
    now: Date.parse('2026-12-23T10:00:00.000Z'),
    window: { start: '2026-11-24', end: '2026-12-23' },
    pending: [
      cal('pending', '2026-12-22T14:05:00', undefined),
      cal('pending before', '2026-11-23T14:05:00', undefined),
    ],
    months: {
      // The November bill, which this window does not ask for: an instalment paid early on it and
      // an immediate debit are both dated inside the window, and a sync never sees either.
      '2026-11': {
        rows: [
          cal('paid early', '2026-09-26T00:00:00', '2026-11-10', {
            curPaymentNum: 3,
            numOfPayments: 3,
          }),
        ],
        immediate: [cal('immediate', '2026-11-25T00:00:00', '2026-11-26')],
      },
      '2026-12': {
        rows: [
          cal('first minute', '2026-11-24T00:00:00', '2026-12-10'),
          cal('last minute before', '2026-11-23T23:59:59', '2026-12-10'),
          cal('unreadable', 'some day', '2026-12-10'),
          cal('instalment', '2026-10-28T00:00:00', '2026-12-10', {
            curPaymentNum: 2,
            numOfPayments: 3,
          }),
        ],
      },
      '2027-01': {
        rows: [
          cal('last minute', '2026-12-23T23:59:59', '2027-01-10'),
          cal('first minute after', '2026-12-24T00:00:00', '2027-01-10'),
          cal('later instalment', '2026-10-28T00:00:00', '2027-01-10', {
            curPaymentNum: 3,
            numOfPayments: 3,
          }),
        ],
        immediate: [cal('December immediate', '2026-12-05T00:00:00', '2026-12-06')],
      },
    },
    synced: [
      'pending 2026-12-22',
      'last minute 2026-12-23',
      'first minute 2026-11-24',
      'instalment 2026-11-28',
      'December immediate 2026-12-05',
    ],
    keptToo: [
      'pending before 2026-11-23',
      'first minute after 2026-12-24',
      'later instalment 2026-12-28',
      'last minute before 2026-11-23',
    ],
    after: 2,
    nameless: (bought: string): Stubs => ({
      ...cal('nameless', bought, '2026-12-10'),
      merchantName: null,
    }),
    outside: [
      ['well before', '2026-11-20T00:00:00'],
      ['the last second before', '2026-11-23T23:59:59'],
      ['the first second after', '2026-12-24T00:00:00'],
      ['well after', '2026-12-28T00:00:00'],
    ],
    inside: [
      ['the first second', '2026-11-24T00:00:00'],
      ['the middle', '2026-12-08T00:00:00'],
      ['the last second', '2026-12-23T23:59:59'],
    ],
  },
  {
    name: 'Isracard',
    acct: accountInput({ provider: 'isracard', providerAccountNumber: '7102' }),
    // The last day of a month: the window starts on the first of it.
    now: Date.parse('2026-12-31T10:00:00.000Z'),
    window: { start: '2026-12-01', end: '2026-12-31' },
    pending: [],
    months: {
      '2026-11': { rows: [isra(11, 'paid early', '05/09/2026', 'תשלום 4 מתוך 4')] },
      '2026-12': {
        rows: [
          isra(21, 'first day', '01/12/2026'),
          isra(22, 'day before', '30/11/2026'),
          isra(23, 'unreadable', 'some day'),
          isra(24, 'instalment', '05/11/2026', 'תשלום 2 מתוך 3'),
        ],
      },
      '2027-01': {
        rows: [
          isra(31, 'last day', '31/12/2026'),
          isra(32, 'day after', '01/01/2027'),
          isra(33, 'later instalment', '05/11/2026', 'תשלום 3 מתוך 3'),
        ],
      },
    },
    synced: ['first day 2026-12-01', 'instalment 2026-12-05', 'last day 2026-12-31'],
    keptToo: ['day before 2026-11-30', 'day after 2027-01-01', 'later instalment 2027-01-05'],
    after: 2,
    nameless: (bought: string): Stubs => ({
      ...isra(25, 'nameless', bought),
      fullSupplierNameHeb: null,
    }),
    outside: [
      ['well before', '20/11/2026'],
      ['the day before', '30/11/2026'],
      ['the day after', '01/01/2027'],
      ['well after', '04/01/2027'],
    ],
    inside: [
      ['the first day', '01/12/2026'],
      ['the middle', '15/12/2026'],
      ['the last day', '31/12/2026'],
    ],
  },
];

describe.each(CARDS)('a sync of $name', (card) => {
  let plain: Synced;
  let captured: Synced;
  beforeAll(async () => {
    months = card.months;
    pending = card.pending;
    plain = await sync(card.acct, card.window, card.now, 'plain');
    captured = await sync(card.acct, card.window, card.now, 'captured');
  });

  it('gives the sync the same rows as a plain fetch', () => {
    expect(named(plain.rows)).toEqual(card.synced);
    expect(captured.rows).toStrictEqual(plain.rows);
    expect(captured.rows.some((r) => 'billingDate' in r)).toBe(false);
  });

  it('asks the bank for the same billing months, request for request', () => {
    expect(plain.requests.length).toBeGreaterThan(2);
    expect(captured.requests).toEqual(plain.requests);
  });

  it('records the rows after the window as a plain fetch does', () => {
    expect(of(plain, 'bank.rows_after_window')).toMatchObject([{ attrs: { count: card.after } }]);
    expect(of(captured, 'bank.rows_after_window')).toEqual(of(plain, 'bank.rows_after_window'));
  });

  it('leaves out and counts the row whose date cannot be read, never naming it', () => {
    expect(of(plain, 'bank.entries_dropped')).toEqual([]);
    expect(of(captured, 'bank.entries_dropped')).toMatchObject([
      { attrs: { what: 'rows with no readable date', count: 1 } },
    ]);
    expect(JSON.stringify(captured.logged)).not.toContain('unreadable');
  });

  it('gives the check every readable row of the window, its bills and its dates', () => {
    expect(named(captured.check?.source?.rows).sort()).toEqual(
      [...card.synced, ...card.keptToo].sort()
    );
    expect(captured.check?.source?.bills).toContainEqual({
      billingDate: '2027-01-10',
      shekel: 100,
      dollar: 0,
      euro: 0,
    });
    expect(captured.check?.window).toEqual(card.window);
  });
});

// The bank sent a row the app cannot turn into one of its own, here for want of a merchant name.
describe.each(CARDS)('a row of $name that cannot be read', (card) => {
  beforeEach(() => {
    months = card.months;
    pending = card.pending;
  });
  const withNameless = (bought: string): void => {
    const december = card.months['2026-12'];
    months = {
      ...card.months,
      '2026-12': { ...december, rows: [...december.rows, card.nameless(bought)] },
    };
  };
  const failureOf = (run: Promise<Synced>): Promise<unknown> =>
    run.then(
      () => 'the account did not fail',
      (error: unknown) => error
    );

  it.each(card.outside)('leaves the sync as it was, dated %s the window', async (_when, bought) => {
    withNameless(bought);
    const plain = await sync(card.acct, card.window, card.now, 'plain');
    const captured = await sync(card.acct, card.window, card.now, 'captured');
    expect(named(plain.rows)).toEqual(card.synced);
    expect(captured.rows).toStrictEqual(plain.rows);
    expect(of(plain, 'bank.entries_dropped')).toEqual([]);
    expect(of(captured, 'bank.entries_dropped')).toMatchObject([
      { attrs: { what: 'rows with no readable date', count: 1 } },
      { attrs: { what: 'rows outside the window', count: 1 } },
    ]);
    // Only counted: neither its date nor the error it gave is in a record.
    expect(JSON.stringify(captured.logged)).not.toMatch(/null|replace|2026-11-2|2027-01-0/);
    expect(named(captured.check?.source?.rows).sort()).toEqual(
      [...card.synced, ...card.keptToo].sort()
    );
  });

  it.each(card.inside)(
    'fails the account as a plain fetch does, on %s of it',
    async (_w, bought) => {
      withNameless(bought);
      const plain = await failureOf(sync(card.acct, card.window, card.now, 'plain'));
      const captured = await failureOf(sync(card.acct, card.window, card.now, 'captured'));
      expect(plain).toBeInstanceOf(Error);
      expect(captured).toStrictEqual(plain);
    }
  );
});

/** The bank's December rows with one more. */
const withRow = (card: (typeof CARDS)[number], extra: Stubs): typeof months => {
  const december = card.months['2026-12'];
  return {
    ...card.months,
    '2026-12': { ...december, rows: [...(december?.rows ?? []), extra] },
  };
};

// A year below 1000 gives a day that is not `YYYY-MM-DD`, which a stored check cannot be compared by.
describe.each(CARDS)('a row of $name dated before the year 1000', (card) => {
  it('counts as unreadable, and leaves the sync as it was', async () => {
    pending = card.pending;
    months = withRow(
      card,
      card.name === 'Visa Cal'
        ? cal('ancient', '0999-06-15T00:00:00', '2026-12-10')
        : isra(26, 'ancient', '15/06/0999')
    );
    const plain = await sync(card.acct, card.window, card.now, 'plain');
    const captured = await sync(card.acct, card.window, card.now, 'captured');

    expect(named(plain.rows)).toEqual(card.synced);
    expect(captured.rows).toStrictEqual(plain.rows);
    expect(of(captured, 'bank.entries_dropped')).toMatchObject([
      { attrs: { what: 'rows with no readable date', count: 2 } },
    ]);
    expect(named(captured.check?.source?.rows).sort()).toEqual(
      [...card.synced, ...card.keptToo].sort()
    );
  });
});

// Israel's clocks move forward on 2026-03-27, so that day starts at +2 and ends at +3.
describe('a window that ends on a daylight-saving day', () => {
  it('gives the sync the same rows as a plain fetch', async () => {
    pending = [];
    months = {
      '2026-03': { rows: [cal('first second', '2026-02-26T00:00:00', '2026-03-10')] },
      '2026-04': {
        rows: [
          cal('last second', '2026-03-27T23:59:59', '2026-04-10'),
          cal('the second after', '2026-03-28T00:00:00', '2026-04-10'),
        ],
      },
    };
    const acct = accountInput({ provider: 'visaCal', providerAccountNumber: '7101' });
    const window = { start: '2026-02-26', end: '2026-03-27' };
    const now = Date.parse('2026-03-27T10:00:00.000Z');
    const plain = await sync(acct, window, now, 'plain');
    const captured = await sync(acct, window, now, 'captured');

    expect(named(plain.rows).sort()).toEqual(['first second 2026-02-26', 'last second 2026-03-27']);
    expect(captured.rows).toStrictEqual(plain.rows);
    expect(captured.requests).toEqual(plain.requests);
    expect(named(captured.check?.source?.rows)).toContain('the second after 2026-03-28');
  });
});
