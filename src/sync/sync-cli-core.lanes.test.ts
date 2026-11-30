/**
 * Every bank at once (DECISIONS #102). The worker syncs each bank's accounts in a lane of their
 * own and runs the lanes together, so a Sync all costs its slowest bank instead of every bank
 * added up. Inside a lane nothing changes: one account after another, a shared sign-in for the
 * cards on one login (DECISIONS #99), and the 45 s pause before each further sign-in. Isracard
 * and Amex share a platform and its bot score, so they are one bank here.
 *
 * Every wait below is a timer on Jest's fake clock, so the times are exact.
 */
import { jest } from '@jest/globals';
import {
  runSyncJob,
  type ScraperFetchResult,
  type ScraperPort,
  type SyncJobDeps,
} from './sync-cli-core.js';
import type { AccountSyncInput } from './run-account-sync.js';
import type { SyncEvent } from './sync-events.js';
import { accountInput, jobDeps, jobSpec, ynabPort } from './test-support/index.js';

const STAGGER_MS = 45_000;
/** What one sign-in costs, per bank. */
const SIGN_IN_MS: Record<string, number> = {
  isracard: 29_000,
  amex: 29_000,
  visaCal: 18_000,
  hapoalim: 4_000,
};

const after = <T>(ms: number, value: T): Promise<T> =>
  new Promise((resolve) => setTimeout(() => resolve(value), ms));

/** One card on its own login: the login's item is `itemName`, the card's number its id. */
const card = (id: string, provider: string, itemName: string): AccountSyncInput =>
  accountInput({
    ynabAccountId: id,
    ynabAccountName: id,
    provider,
    itemName,
    providerAccountNumber: id,
    startDate: '2026-05-01', // a 1-month lookback: one window
  });

interface SignIn {
  login: string;
  /** When it started, in ms from the job's start. */
  at: number;
}

interface TimedRun {
  events: SyncEvent[];
  signIns: SignIn[];
  /** The job's wall-clock time. */
  ms: number;
  /** When `runSyncJob` resolved or rejected, in ms from the job's start. */
  settledMs: number;
  /** What `runSyncJob` rejected with, if it did. */
  failure: unknown;
}

/**
 * Run a job over `accounts` on the fake clock. Each sign-in takes its bank's `SIGN_IN_MS` and
 * returns the one card whose number is the account id on that login.
 */
async function runTimed(
  accounts: AccountSyncInput[],
  overrides: Partial<SyncJobDeps> = {}
): Promise<TimedRun> {
  const t0 = Date.now();
  const events: SyncEvent[] = [];
  const signIns: SignIn[] = [];
  const cardsOf = (itemName: string | undefined): string[] =>
    accounts.filter((a) => a.itemName === itemName).map((a) => a.ynabAccountId);
  const bank: ScraperPort = {
    fetchTransactions: async (provider, _start, _end, itemName): Promise<ScraperFetchResult> => {
      signIns.push({ login: `${provider}/${itemName}`, at: Date.now() - t0 });
      await after(SIGN_IN_MS[provider] ?? 1_000, null);
      return {
        success: true,
        accounts: cardsOf(itemName).map((accountNumber) => ({ accountNumber, txns: [] })),
      };
    },
  };
  let failure: unknown;
  let settledMs = -1;
  const run = runSyncJob(
    jobSpec({ accounts, staggerMs: STAGGER_MS }),
    jobDeps({ scraperFor: () => bank, sleep: (ms) => after(ms, undefined), ...overrides }),
    (e) => events.push(e)
  )
    .catch((err: unknown) => {
      failure = err;
    })
    .finally(() => {
      settledMs = Date.now() - t0;
    });
  await jest.runAllTimersAsync();
  await run;
  return { events, signIns, ms: Date.now() - t0, settledMs, failure };
}

const startOf = (r: TimedRun, login: string): number | undefined =>
  r.signIns.find((s) => s.login === login)?.at;

const finished = (r: TimedRun): string[] =>
  r.events
    .filter((e) => e.type === 'account-done')
    .map((e) => e.accountId)
    .sort();

beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse('2026-05-31T09:00:00.000Z') });
});
afterEach(() => {
  jest.useRealTimers();
});

describe('every bank at once', () => {
  const THREE_BANKS = [
    card('7101', 'isracard', 'Isracard-A'),
    card('7102', 'visaCal', 'Visa-A'),
    card('7103', 'hapoalim', 'Bank'),
  ];

  it('signs in to every bank at the same moment', async () => {
    const r = await runTimed(THREE_BANKS);

    expect(r.signIns).toEqual([
      { login: 'isracard/Isracard-A', at: 0 },
      { login: 'visaCal/Visa-A', at: 0 },
      { login: 'hapoalim/Bank', at: 0 },
    ]);
  });

  it('takes as long as its slowest bank, not every bank added up', async () => {
    const r = await runTimed(THREE_BANKS);

    expect(finished(r)).toEqual(['7101', '7102', '7103']);
    expect(r.ms).toBe(29_000);
  });

  it('inside one bank, a second login still waits for the first and the 45 s pause', async () => {
    const r = await runTimed([
      card('7101', 'isracard', 'Isracard-A'),
      card('7104', 'isracard', 'Isracard-B'),
      card('7102', 'visaCal', 'Visa-A'),
    ]);

    expect(startOf(r, 'visaCal/Visa-A')).toBe(0);
    expect(startOf(r, 'isracard/Isracard-B')).toBe(29_000 + STAGGER_MS);
    expect(r.ms).toBe(29_000 + STAGGER_MS + 29_000);
  });

  it('Isracard and Amex are one bank: an Amex login waits for Isracard’s, after the pause', async () => {
    const r = await runTimed([
      card('7101', 'isracard', 'Isracard-A'),
      card('7105', 'amex', 'Amex-A'),
      card('7102', 'visaCal', 'Visa-A'),
    ]);

    expect(startOf(r, 'amex/Amex-A')).toBe(29_000 + STAGGER_MS);
    expect(startOf(r, 'visaCal/Visa-A')).toBe(0);
  });

  it('reads its YNAB setup data all at once, so setup costs its slowest read', async () => {
    const t0 = Date.now();
    const reads: Array<[string, number]> = [];
    const read =
      <T>(name: string, ms: number, value: T) =>
      (): Promise<T> => {
        reads.push([name, Date.now() - t0]);
        return after(ms, value);
      };
    const r = await runTimed([], {
      ynab: ynabPort({
        getTransactions: read('history', 5_600, { transactions: [] }),
        getCategories: read('categories', 900, { category_groups: [] }),
        getPayees: read('payees', 200, { payees: [] }),
        getAccounts: read('accounts', 300, { accounts: [] }),
      }),
    });

    expect(reads).toEqual([
      ['history', 0],
      ['categories', 0],
      ['payees', 0],
      ['accounts', 0],
    ]);
    expect(r.ms).toBe(5_600);
  });
});

describe('telling the screen about a pause', () => {
  it('names the account that waits for the 45 s pause, before it starts, so /sync can say so', async () => {
    const r = await runTimed([
      card('7101', 'isracard', 'Isracard-A'),
      card('7104', 'isracard', 'Isracard-B'),
      card('7102', 'visaCal', 'Visa-A'),
    ]);

    const waits = r.events.filter((e) => e.type === 'waiting');
    expect(waits).toEqual([{ v: 1, accountId: '7104', type: 'waiting', waitMs: STAGGER_MS }]);
    const of7104 = r.events.filter((e) => e.accountId === '7104').map((e) => e.type);
    expect(of7104[0]).toBe('waiting'); // before its first step
  });

  it('a card sharing a sign-in never waits, so it never says so', async () => {
    const r = await runTimed([
      card('7101', 'isracard', 'Isracard-A'),
      accountInput({
        ynabAccountId: '7103',
        ynabAccountName: '7103',
        provider: 'isracard',
        itemName: 'Isracard-A',
        providerAccountNumber: '7103',
        startDate: '2026-05-01',
      }),
    ]);

    expect(r.events.filter((e) => e.type === 'waiting')).toEqual([]);
  });
});

describe('when something stops a bank', () => {
  it('a cancel stops every bank before its next account, with one cancelled event', async () => {
    let cancelled = false;
    setTimeout(() => {
      cancelled = true;
    }, 10_000); // while the first Isracard and Visa Cal sign-ins run
    const r = await runTimed(
      [
        card('7101', 'isracard', 'Isracard-A'),
        card('7104', 'isracard', 'Isracard-B'),
        card('7102', 'visaCal', 'Visa-A'),
        card('7106', 'visaCal', 'Visa-B'),
      ],
      { isCancelled: () => cancelled }
    );

    expect(r.signIns.map((s) => s.login).sort()).toEqual(['isracard/Isracard-A', 'visaCal/Visa-A']);
    expect(finished(r)).toEqual(['7101', '7102']); // each finishes the sign-in it was in
    expect(r.events.filter((e) => e.type === 'cancelled')).toHaveLength(1);
    expect(r.events.at(-1)?.type).toBe('all-done');
  });

  it('a bank whose lane breaks lets the other banks finish, then fails the job', async () => {
    // Isracard's pause throws at 29 s, outside any account, so its lane stops there. Visa Cal's
    // lane pauses without trouble and runs to 81 s: 18 s, the 45 s pause, 18 s.
    const r = await runTimed(
      [
        card('7101', 'isracard', 'Isracard-A'),
        card('7104', 'isracard', 'Isracard-B'),
        card('7102', 'visaCal', 'Visa-A'),
        card('7106', 'visaCal', 'Visa-B'),
      ],
      {
        sleep: (ms) =>
          Date.now() >= Date.parse('2026-05-31T09:00:29.000Z')
            ? Promise.reject(new Error('sleep broke'))
            : after(ms, undefined),
      }
    );

    expect(finished(r)).toEqual(['7101', '7102', '7106']);
    expect(r.failure).toMatchObject({ message: 'sleep broke' });
    expect(r.settledMs).toBe(18_000 + STAGGER_MS + 18_000); // only once Visa Cal finished
    expect(r.events.some((e) => e.type === 'all-done')).toBe(false);
  });
});
