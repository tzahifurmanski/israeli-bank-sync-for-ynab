import { describe, expect, it } from '@jest/globals';
import { israelDayEndMs, israelDayStartMs, israelYmd } from '../sync/calendar.js';
import { DemoBank, DEMO_BANK_TIMING, demoLoginAccounts, demoScrapedTxn } from './demo-bank.js';
import {
  DEMO_ACCOUNTS,
  DEMO_BANK_ROWS,
  DEMO_RECONCILE_EXTRA_MILLI,
  DEMO_RECONCILE_OFF_ACCOUNT,
  demoAccountBalance,
} from './demo-dataset.js';
import { createDemoYnabModel } from './demo-ynab.js';
import { toMilliunits } from '../sync/milliunits.js';

/** The demo's bank (DECISIONS #129): a `ScraperPort` that answers each demo login like a bank. */

const NOW = Date.parse('2026-06-15T09:00:00.000Z');
const TODAY = israelYmd(NOW);

function bank(): { bank: DemoBank; sleeps: number[] } {
  const sleeps: number[] = [];
  return {
    sleeps,
    bank: new DemoBank({
      now: () => NOW,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    }),
  };
}

describe('demoScrapedTxn', () => {
  it('stamps a row at the Israel midnight of its day, as a scraper does', () => {
    const txn = demoScrapedTxn(
      { daysAgo: 3, amount: -12.5, description: 'X', identifier: '1', memo: 'm', shows: 'history' },
      TODAY
    );
    expect(txn).toMatchObject({
      date: new Date(israelDayStartMs('2026-06-12')).toISOString(),
      chargedAmount: -12.5,
      originalCurrency: 'ILS',
      status: 'completed',
      identifier: '1',
      memo: 'm',
    });
    expect(israelYmd(Date.parse(txn.date))).toBe('2026-06-12');
  });
});

describe('demoLoginAccounts', () => {
  it('returns every card on one login', () => {
    const cards = demoLoginAccounts('visaCal', 'Demo-VisaCal', TODAY);
    expect(cards?.map((c) => c.accountNumber)).toEqual(['7101', '7102']);
  });

  it('knows no login outside the dataset', () => {
    expect(demoLoginAccounts('visaCal', 'Visa-Real', TODAY)).toBeUndefined();
    expect(demoLoginAccounts('hapoalim', undefined, TODAY)).toBeUndefined();
  });
});

describe('demo balances', () => {
  it('each demo account reports a balance', async () => {
    const { bank: b } = bank();
    for (const [provider, itemName, expected] of [
      ['oneZero', 'Demo-OneZero', ['DEMO-CHECKING']],
      ['visaCal', 'Demo-VisaCal', ['7101', '7102']],
      ['max', 'Demo-Max-Alex', ['7103']],
      ['amex', 'Demo-Amex', ['7105']],
    ] as const) {
      const result = await b.fetchTransactions(provider, new Date(0), undefined, itemName);
      if (!result.success) throw new Error('expected success');
      expect(result.accounts.map((a) => a.accountNumber)).toEqual(expected);
      for (const account of result.accounts) {
        expect(typeof account.balance).toBe('number');
      }
    }
  });

  it('equals YNAB’s cleared balance once every demo row is imported, except on the off card', async () => {
    const accounts = (await createDemoYnabModel(TODAY).getAccounts('b')).accounts;
    for (const account of DEMO_ACCOUNTS) {
      if (!account.sync) continue;
      const startsAt = accounts.find((a) => a.id === account.id)?.cleared_balance ?? 0;
      // The import adds every bank row YNAB did not already hold, cleared; a pending row the
      // bank row updates moves from uncleared to cleared at the bank's amount.
      const imported = (DEMO_BANK_ROWS[account.key] ?? [])
        .filter((r) => r.shows !== 'already-in-ynab')
        .reduce((sum, r) => sum + toMilliunits(r.amount), 0);
      const extra = account.key === DEMO_RECONCILE_OFF_ACCOUNT ? DEMO_RECONCILE_EXTRA_MILLI : 0;
      expect(toMilliunits(demoAccountBalance(account.key))).toBe(startsAt - extra + imported);
    }
  });

  it('leaves exactly one account whose cleared balance the bank does not match', () => {
    expect(DEMO_RECONCILE_EXTRA_MILLI).not.toBe(0);
    expect(DEMO_ACCOUNTS.find((a) => a.key === DEMO_RECONCILE_OFF_ACCOUNT)?.sync).toBeDefined();
  });
});

describe('DemoBank', () => {
  it('signs in with the library’s progress events, in order, at the demo’s pace', async () => {
    const { bank: b, sleeps } = bank();
    const events: string[] = [];
    const result = await b.fetchTransactions(
      'max',
      new Date(israelDayStartMs('2026-05-15')),
      new Date(israelDayEndMs(TODAY)),
      'Demo-Max-Alex',
      (type) => events.push(type)
    );
    expect(events).toEqual([
      'START_SCRAPING',
      'INITIALIZING',
      'LOGGING_IN',
      'LOGIN_SUCCESS',
      'TERMINATING',
      'END_SCRAPING',
    ]);
    expect(sleeps).toEqual([
      DEMO_BANK_TIMING.startMs,
      DEMO_BANK_TIMING.signInMs,
      DEMO_BANK_TIMING.fetchMs,
    ]);
    expect(result.success && result.accounts.map((a) => a.accountNumber)).toEqual(['7103']);
  });

  it('returns only the rows inside the window', async () => {
    const { bank: b } = bank();
    const all = await b.fetchTransactions('max', new Date(0), undefined, 'Demo-Max-Sam');
    const window = await b.fetchTransactions(
      'max',
      new Date(israelDayStartMs('2026-06-09')),
      new Date(israelDayEndMs('2026-06-10')),
      'Demo-Max-Sam'
    );
    if (!all.success || !window.success) throw new Error('expected success');
    expect(all.accounts[0]?.txns).toHaveLength(4);
    expect(window.accounts[0]?.txns.map((t) => t.description)).toEqual([
      'צעצועי ירח קריית שמונה',
      'בית מרקחת הגליל נהריה',
    ]);
  });

  it('rejects a login that is not a demo login, as a wrong password', async () => {
    const { bank: b } = bank();
    const events: string[] = [];
    const result = await b.fetchTransactions('max', new Date(0), undefined, undefined, (type) =>
      events.push(type)
    );
    expect(result).toEqual({
      success: false,
      errorType: 'invalidPassword',
      errorMessage: 'demo bank: "(no item)" is not one of the demo logins',
    });
    expect(events.at(-1)).toBe('LOGIN_FAILED');
  });

  it('takes a custom pace, and works without a progress listener', async () => {
    const sleeps: number[] = [];
    const b = new DemoBank({
      now: () => NOW,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      timing: { startMs: 1, signInMs: 2, fetchMs: 3 },
    });
    await b.fetchTransactions('oneZero', new Date(0), undefined, 'Demo-OneZero');
    expect(sleeps).toEqual([1, 2, 3]);
  });
});
