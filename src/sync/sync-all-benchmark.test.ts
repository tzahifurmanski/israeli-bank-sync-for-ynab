/**
 * The fake-bank benchmark for "Sync all".
 *
 * Runs the REAL `runSyncJob` and `runAccountSync` over a synthetic config shaped like a
 * nine-account setup used for the measurements (9 accounts on 6 logins: one Hapoalim, one OneZero, two Visa Cal logins with one card
 * each, and two Isracard logins with three and two cards), with fake banks that cost a fixed
 * simulated time per login and the real 45 s same-bank pause, all on Jest's fake clock. Lanes
 * that run at the same time are simulated too, since every wait is a timer.
 *
 * It pins what a 1-month Sync all costs in logins, pauses and simulated wall-clock time, so a
 * change to how the sync is orchestrated shows its effect in this file's diff. The cards on
 * one login share its sign-in (sync-cli-core.shared-login.test.ts), and every bank syncs at once
 * in a lane of its own (sync-cli-core.lanes.test.ts), so a run costs setup plus its slowest bank.
 *
 * The costs below are measured, not guessed: on the code before logins were shared, the
 * real Sync all on israeli-bank-scrapers 6.13.0 took 7m 06.0s, and this
 * simulated 7m 05.8s (docs/perf/sync-all-baseline-2026-11.md). Re-measure them when a scraper
 * bump or a bank changes how long a login takes; the counts do not depend on them.
 */
import { jest } from '@jest/globals';
import { runSyncJob, type ScraperFetchResult, type ScraperPort } from './sync-cli-core.js';
import {
  createTimingRecorder,
  summarizeSpans,
  type SpanOutcome,
  type TimingSummary,
} from './sync-timings.js';
import type { AccountSyncInput } from './run-account-sync.js';
import type { SyncEvent } from './sync-events.js';
import type { SyncSession } from './types.js';
import { accountInput, jobDeps, jobSpec, ynabPort } from './test-support/index.js';

/** Measured cost of one login + download, per bank (see the header). */
const LOGIN_COST_MS: Record<string, number> = {
  hapoalim: 4_000,
  isracard: 29_000, // 6.13.0 waits 2.5–3 s before each of its six requests
  visaCal: 18_000,
  oneZero: 5_000,
};
function loginCostMs(provider: string): number {
  const ms = LOGIN_COST_MS[provider];
  if (ms === undefined) throw new Error(`no measured login cost for ${provider}`);
  return ms;
}
/** Measured cost of each YNAB read: setup's four, then one history read per account. */
const YNAB_COST_MS = {
  budgetHistory: 5_600,
  categories: 900,
  payees: 200,
  accounts: 300,
  accountHistory: 400,
};

const after = <T>(ms: number, value: T): Promise<T> =>
  new Promise((resolve) => setTimeout(() => resolve(value), ms));
const STAGGER_MS = 45_000;

/** The cards each login returns (the scraper hands back every card on a login). */
const CARDS_BY_LOGIN: Record<string, string[]> = {
  Bank: ['100200'],
  Zero: ['300400'],
  'Visa-A': ['1111'],
  'Visa-B': ['2222'],
  'Isracard-A': ['3331', '3332', '3333'],
  'Isracard-B': ['4441', '4442'],
};

const account = (id: string, provider: string, itemName: string, card?: string): AccountSyncInput =>
  accountInput({
    ynabAccountId: id,
    ynabAccountName: id,
    provider,
    itemName,
    startDate: '2026-05-01', // a 1-month lookback: one window for every bank
    ...(card !== undefined ? { providerAccountNumber: card } : {}),
  });

/** In the worker's order: interactive banks first (`orderAccountsForSync`), config order inside. */
const SYNC_ALL: AccountSyncInput[] = [
  account('Checking', 'hapoalim', 'Bank'),
  account('Isracard 3331', 'isracard', 'Isracard-A', '3331'),
  account('Isracard 3332', 'isracard', 'Isracard-A', '3332'),
  account('Isracard 3333', 'isracard', 'Isracard-A', '3333'),
  account('Isracard 4441', 'isracard', 'Isracard-B', '4441'),
  account('Isracard 4442', 'isracard', 'Isracard-B', '4442'),
  account('OneZero', 'oneZero', 'Zero'),
  account('Visa 1111', 'visaCal', 'Visa-A', '1111'),
  account('Visa 2222', 'visaCal', 'Visa-B', '2222'),
];

async function runSyncAll(
  options: {
    /** A login whose first sign-in fails with `result` (and whose next one succeeds). */
    failOnce?: { login: string; result: ScraperFetchResult };
    /** Each login's last recorded attempt, as the worker reads it from the timing reports. */
    history?: Map<string, SpanOutcome>;
  } = {}
): Promise<{
  logins: string[];
  events: SyncEvent[];
  summary: TimingSummary;
}> {
  const logins: string[] = [];
  const events: SyncEvent[] = [];
  let failOnce = options.failOnce;
  const bank: ScraperPort = {
    fetchTransactions: async (provider, _start, _end, itemName) => {
      logins.push(`${provider}/${itemName}`);
      await after(loginCostMs(provider), null);
      if (failOnce !== undefined && itemName === failOnce.login) {
        const { result } = failOnce;
        failOnce = undefined;
        return result;
      }
      return {
        success: true,
        accounts: (CARDS_BY_LOGIN[itemName!] ?? []).map((accountNumber) => ({
          accountNumber,
          txns: [],
        })),
      };
    },
  };
  const timer = createTimingRecorder(Date.now);
  const run = runSyncJob(
    jobSpec({ accounts: SYNC_ALL, staggerMs: STAGGER_MS }),
    jobDeps({
      ynab: ynabPort({
        getTransactions: (_budget, options) =>
          after(options?.accountId ? YNAB_COST_MS.accountHistory : YNAB_COST_MS.budgetHistory, {
            transactions: [],
          }),
        getCategories: () => after(YNAB_COST_MS.categories, { category_groups: [] }),
        getPayees: () => after(YNAB_COST_MS.payees, { payees: [] }),
        getAccounts: () => after(YNAB_COST_MS.accounts, { accounts: [] }),
      }),
      scraperFor: () => bank,
      loadLoginOutcomes: () => Promise.resolve(options.history ?? new Map()),
      sleep: (ms) => after(ms, undefined),
      timer,
    }),
    (e) => events.push(e)
  );
  await jest.runAllTimersAsync();
  await run;
  return { logins, events, summary: summarizeSpans(timer.spans(), Date.now()) };
}

beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse('2026-05-31T09:00:00.000Z') });
});
afterEach(() => {
  jest.useRealTimers();
});

describe('Sync all (fake banks, 1-month lookback)', () => {
  it('syncs every account', async () => {
    const { events } = await runSyncAll();
    expect(events.filter((e) => e.type === 'account-done')).toHaveLength(9);
    expect(events.filter((e) => e.type === 'account-error')).toEqual([]);
  });

  it('signs in once per 1Password item: 6 logins, 2 of them to Isracard', async () => {
    const { logins, summary } = await runSyncAll();
    // Sorted: the banks sign in at the same time, so their order is not the point.
    expect([...logins].sort()).toEqual([
      'hapoalim/Bank',
      'isracard/Isracard-A',
      'isracard/Isracard-B',
      'oneZero/Zero',
      'visaCal/Visa-A',
      'visaCal/Visa-B',
    ]);
    expect(summary.counts).toEqual({ accounts: 9, logins: 6, pauses: 2 });
    expect(summary.metrics['login:isracard/Isracard-A']).toMatchObject({ count: 1 });
  });

  it('pauses 45 s only before a second login to a bank: 1 Isracard + 1 Visa = 90 s', async () => {
    const { summary } = await runSyncAll();
    expect(summary.metrics.pauses).toMatchObject({ ms: 90_000, count: 2 });
  });

  it('reads its YNAB setup data all at once: 5.6 s, the budget history', async () => {
    const { summary } = await runSyncAll();
    expect(summary.metrics.setup?.ms).toBe(5_600);
  });

  it('takes 1m 50.6s: setup, then its slowest bank, Isracard (two 29 s logins, the 45 s pause, five 0.4 s account reads)', async () => {
    const { summary } = await runSyncAll();
    expect(summary.metrics.job?.ms).toBe(110_600);
  });
});

// One failed Cal sign-in whose login succeeded last time; the worker signs in once more after
// the pause. DECISIONS #96: Cal rejects the second login's sign-in. DECISIONS #106 (2026-11-16):
// Cal accepts the first login's sign-in, but its dashboard never loads.
describe.each<[string, string, ScraperFetchResult, string[]]>([
  [
    'Cal rejects one sign-in once',
    'Visa-B',
    { success: false, errorType: 'invalidPassword', errorMessage: '' },
    ['visaCal/Visa-A', 'visaCal/Visa-B', 'visaCal/Visa-B'],
  ],
  [
    "Cal's dashboard never loads once",
    'Visa-A',
    { success: false, errorType: 'timeout', errorMessage: 'get init data in session storage' },
    ['visaCal/Visa-A', 'visaCal/Visa-A', 'visaCal/Visa-B'],
  ],
])('Sync all when %s (its last sign-in succeeded)', (_when, login, result, calLogins) => {
  const run = (): ReturnType<typeof runSyncAll> =>
    runSyncAll({ failOnce: { login, result }, history: new Map([[login, 'ok']]) });

  it('still syncs every account', async () => {
    const { events } = await run();
    expect(events.filter((e) => e.type === 'account-done')).toHaveLength(9);
  });

  it('costs one more Visa Cal login and one more 45 s pause: 7 logins, 3 pauses', async () => {
    const { logins, summary } = await run();
    expect(logins.filter((l) => l.startsWith('visaCal/'))).toEqual(calLogins);
    expect(summary.counts).toEqual({ accounts: 9, logins: 7, pauses: 3 });
  });

  it('takes 2m 30.4s: one more 18 s login and 45 s pause make Visa Cal the slowest bank (144.8 s)', async () => {
    const { summary } = await run();
    expect(summary.metrics.job?.ms).toBe(150_400);
  });
});

describe('Long lookback with a middle-window failure and missing-window retry', () => {
  it('signs in once per window across shared cards with same-bank pauses, and retries only the missing window', async () => {
    const isracardAccounts: AccountSyncInput[] = [
      accountInput({
        ynabAccountId: 'Isracard 3331',
        ynabAccountName: 'Isracard 3331',
        provider: 'isracard',
        itemName: 'Isracard-A',
        startDate: '2025-09-01',
        maxMonths: 3,
        providerAccountNumber: '3331',
      }),
      accountInput({
        ynabAccountId: 'Isracard 3332',
        ynabAccountName: 'Isracard 3332',
        provider: 'isracard',
        itemName: 'Isracard-A',
        startDate: '2025-09-01',
        maxMonths: 3,
        providerAccountNumber: '3332',
      }),
      accountInput({
        ynabAccountId: 'Isracard 3333',
        ynabAccountName: 'Isracard 3333',
        provider: 'isracard',
        itemName: 'Isracard-A',
        startDate: '2025-09-01',
        maxMonths: 3,
        providerAccountNumber: '3333',
      }),
    ];

    const logins: string[] = [];
    const events: SyncEvent[] = [];
    const writtenSessions = new Map<string, SyncSession>();
    let callIndex = 0;
    const bank: ScraperPort = {
      fetchTransactions: async (provider, _start, _end, itemName) => {
        callIndex++;
        logins.push(`${provider}/${itemName}`);
        await after(loginCostMs(provider), null);
        if (callIndex === 2) {
          return { success: false, errorType: 'timeout', errorMessage: 'Request timed out' };
        }
        return {
          success: true,
          accounts: (CARDS_BY_LOGIN[itemName!] ?? []).map((accountNumber) => ({
            accountNumber,
            txns: [],
          })),
        };
      },
    };
    const timer = createTimingRecorder(Date.now);
    const run = runSyncJob(
      jobSpec({ accounts: isracardAccounts, staggerMs: STAGGER_MS }),
      jobDeps({
        ynab: ynabPort({
          getTransactions: (_budget, options) =>
            after(options?.accountId ? YNAB_COST_MS.accountHistory : YNAB_COST_MS.budgetHistory, {
              transactions: [],
            }),
          getCategories: () => after(YNAB_COST_MS.categories, { category_groups: [] }),
          getPayees: () => after(YNAB_COST_MS.payees, { payees: [] }),
          getAccounts: () => after(YNAB_COST_MS.accounts, { accounts: [] }),
        }),
        scraperFor: () => bank,
        loadLoginOutcomes: () => Promise.resolve(new Map()),
        writeSession: (s) => {
          writtenSessions.set(s.id, s);
          return Promise.resolve(`sessions/${s.id}.json`);
        },
        sleep: (ms) => after(ms, undefined),
        timer,
      }),
      (e) => events.push(e)
    );
    await jest.runAllTimersAsync();
    await run;

    // 3 windows over 2025-09-01..2026-05-31 (maxMonths 3): 1 shared login per window = 3 logins,
    // 2 same-bank pauses (45 s each).
    expect(logins).toEqual(['isracard/Isracard-A', 'isracard/Isracard-A', 'isracard/Isracard-A']);
    const summary = summarizeSpans(timer.spans(), Date.now());
    expect(summary.counts).toEqual({ accounts: 3, logins: 3, pauses: 2 });
    expect(summary.metrics.pauses).toMatchObject({ ms: 90_000, count: 2 });
    const errors = events.filter((e) => e.type === 'account-error');
    expect(errors).toHaveLength(3);
    const missing = errors[0]?.missingWindows;
    expect(missing).toHaveLength(1);

    // Retry only the missing window: 1 shared login, 0 pauses, all 3 accounts finish.
    const retryLogins: string[] = [];
    const retryEvents: SyncEvent[] = [];
    const retryTimer = createTimingRecorder(Date.now);
    const retryBank: ScraperPort = {
      fetchTransactions: async (provider, _start, _end, itemName) => {
        retryLogins.push(`${provider}/${itemName}`);
        await after(loginCostMs(provider), null);
        return {
          success: true,
          accounts: (CARDS_BY_LOGIN[itemName!] ?? []).map((accountNumber) => ({
            accountNumber,
            txns: [],
          })),
        };
      },
    };
    const retryRun = runSyncJob(
      jobSpec({
        accounts: isracardAccounts.map((a) => {
          const priorSessionId = errors.find((e) => e.accountId === a.ynabAccountId)?.sessionId;
          return {
            ...a,
            ...(missing ? { windows: missing } : {}),
            ...(priorSessionId ? { priorSessionId } : {}),
          };
        }),
        staggerMs: STAGGER_MS,
      }),
      jobDeps({
        ynab: ynabPort({
          getTransactions: (_budget, options) =>
            after(options?.accountId ? YNAB_COST_MS.accountHistory : YNAB_COST_MS.budgetHistory, {
              transactions: [],
            }),
          getCategories: () => after(YNAB_COST_MS.categories, { category_groups: [] }),
          getPayees: () => after(YNAB_COST_MS.payees, { payees: [] }),
          getAccounts: () => after(YNAB_COST_MS.accounts, { accounts: [] }),
        }),
        scraperFor: () => retryBank,
        loadLoginOutcomes: () => Promise.resolve(new Map()),
        loadPriorSession: async (_accountId, priorSessionId) => {
          const s = priorSessionId ? writtenSessions.get(priorSessionId) : undefined;
          return s
            ? { status: 'ok', session: s }
            : { status: 'superseded', reason: 'missing session' };
        },
        sleep: (ms) => after(ms, undefined),
        timer: retryTimer,
      }),
      (e) => retryEvents.push(e)
    );
    await jest.runAllTimersAsync();
    await retryRun;

    expect(retryLogins).toEqual(['isracard/Isracard-A']);
    const retrySummary = summarizeSpans(retryTimer.spans(), Date.now());
    expect(retrySummary.counts).toEqual({ accounts: 3, logins: 1, pauses: 0 });
    expect(retryEvents.filter((e) => e.type === 'account-done')).toHaveLength(3);
  });
});
