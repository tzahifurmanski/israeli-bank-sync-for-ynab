/**
 * The worker's timings: which spans `runSyncJob` (and the real `runAccountSync` under it)
 * records, and the per-account duration it adds to the terminal events. Behaviour without a
 * timer is pinned by `sync-cli-core.test.ts`; this file only adds a recorder.
 */
import {
  runSyncJob,
  fetchWindowVia,
  type ScraperFetchResult,
  type ScraperPort,
} from './sync-cli-core.js';
import { createTimingRecorder, type TimingRecorder, type TimingSpan } from './sync-timings.js';
import type { SyncEvent } from './sync-events.js';
import type { AccountSyncInput } from './run-account-sync.js';
import { accountInput, jobDeps, jobSpec, ynabPort } from './test-support/index.js';

interface Clock {
  now: () => number;
  tick: (ms: number) => void;
}
function manualClock(): Clock {
  let t = 0;
  return { now: () => t, tick: (ms) => (t += ms) };
}

const ONE_ROW: ScraperFetchResult = {
  success: true,
  accounts: [
    {
      accountNumber: '1234',
      txns: [
        {
          type: 'normal',
          date: '2026-05-10T10:00:00.000Z',
          processedDate: '2026-05-10T10:00:00.000Z',
          originalAmount: -42.5,
          originalCurrency: 'ILS',
          chargedAmount: -42.5,
          description: 'Test Shop',
          status: 'completed',
        },
      ],
    },
  ],
};

/**
 * A scraper that emits the library's real progress order, the clock moving between events:
 * page 5 s (start → LOGGING_IN), sign-in 6 s, download 8 s, close 0.5 s.
 */
function progressScraper(
  clock: Clock,
  result: ScraperFetchResult = ONE_ROW
): ScraperPort & {
  progressArgs: Array<((type: string) => void) | undefined>;
} {
  const progressArgs: Array<((type: string) => void) | undefined> = [];
  return {
    progressArgs,
    fetchTransactions: (_provider, _start, _end, _item, onProgress) => {
      progressArgs.push(onProgress);
      onProgress?.('START_SCRAPING');
      clock.tick(1000);
      onProgress?.('INITIALIZING');
      clock.tick(4000);
      onProgress?.('LOGGING_IN');
      clock.tick(6000);
      onProgress?.('LOGIN_SUCCESS');
      clock.tick(8000);
      onProgress?.('TERMINATING');
      clock.tick(500);
      onProgress?.('END_SCRAPING');
      return Promise.resolve(result);
    },
  };
}

const spanNamed = (spans: TimingSpan[], name: string): TimingSpan[] =>
  spans.filter((s) => s.name === name);
const childrenOf = (spans: TimingSpan[], parent: TimingSpan): TimingSpan[] =>
  spans.filter((s) => s.parentId === parent.id);
const durationOf = (s: TimingSpan): number => s.endMs! - s.startMs;

async function runWithTimer(
  accounts: AccountSyncInput[],
  over: {
    clock?: Clock;
    scraper?: ScraperPort;
    staggerMs?: number;
    deps?: Parameters<typeof jobDeps>[0];
  } = {}
): Promise<{ spans: TimingSpan[]; events: SyncEvent[]; timer: TimingRecorder; clock: Clock }> {
  const clock = over.clock ?? manualClock();
  const timer = createTimingRecorder(clock.now);
  const events: SyncEvent[] = [];
  const scraper = over.scraper ?? progressScraper(clock);
  await runSyncJob(
    jobSpec({ accounts, staggerMs: over.staggerMs ?? 0 }),
    jobDeps({
      scraperFor: () => scraper,
      sleep: (ms) => {
        clock.tick(ms);
        return Promise.resolve();
      },
      timer,
      ...over.deps,
    }),
    (e) => events.push(e)
  );
  return { spans: timer.spans(), events, timer, clock };
}

const maxAccount = (over: Partial<AccountSyncInput> = {}): AccountSyncInput =>
  accountInput({
    ynabAccountId: 'acct-max',
    ynabAccountName: 'Max - 7101',
    provider: 'max',
    startDate: '2026-05-01',
    ...over,
  });

describe('runSyncJob timings', () => {
  it('records the job and, under setup, each setup step in the order it runs', async () => {
    const { spans } = await runWithTimer([maxAccount()]);
    const [job] = spanNamed(spans, 'job');
    const [setup] = spanNamed(spans, 'setup');
    expect(job?.endMs).toBeDefined();
    expect(setup?.parentId).toBe(job!.id);
    expect(childrenOf(spans, setup!).map((s) => s.name)).toEqual([
      'setup.rules',
      'setup.loginHistory',
      'setup.ynab.history',
      'setup.ynab.categories',
      'setup.ynab.payees',
      'setup.aliases',
      'setup.decisions',
      'setup.ynab.accounts',
    ]);
    expect(childrenOf(spans, setup!).every((s) => s.attrs.outcome === 'ok')).toBe(true);
  });

  it('records an account span named after the account, with its provider and login', async () => {
    const { spans } = await runWithTimer([maxAccount({ itemName: 'Max-Alex' })]);
    const [job] = spanNamed(spans, 'job');
    const [account] = spanNamed(spans, 'account');
    expect(account).toMatchObject({
      parentId: job!.id,
      attrs: {
        provider: 'max',
        login: 'Max-Alex',
        accountId: 'acct-max',
        accountName: 'Max - 7101',
        outcome: 'ok',
      },
    });
  });

  it('names the login by the default item name when the account sets none', async () => {
    const { spans } = await runWithTimer([maxAccount()]);
    expect(spanNamed(spans, 'account')[0]?.attrs.login).toBe('Max');
  });

  it('records each fetch window under its account, split into page, sign-in, download and close', async () => {
    const { spans } = await runWithTimer([maxAccount()]);
    const [account] = spanNamed(spans, 'account');
    const [fetch] = spanNamed(spans, 'fetch');
    expect(fetch).toMatchObject({
      parentId: account!.id,
      attrs: {
        provider: 'max',
        login: 'Max',
        window: '2026-05-01..2026-05-31',
        rows: 1,
        outcome: 'ok',
      },
    });
    expect(durationOf(fetch!)).toBe(19_500);
    const phases = childrenOf(spans, fetch!);
    expect(phases.map((p) => [p.name, durationOf(p)])).toEqual([
      ['login.page', 5000],
      ['login.signin', 6000],
      ['login.download', 8000],
      ['login.close', 500],
    ]);
    expect(phases.some((p) => p.attrs.waitsOnUser)).toBe(false);
  });

  it('marks an interactive bank’s fetch and its page and sign-in steps as waiting on the user', async () => {
    const { spans } = await runWithTimer([
      accountInput({ ynabAccountId: 'acct-isr', provider: 'isracard', startDate: '2026-05-01' }),
    ]);
    const [fetch] = spanNamed(spans, 'fetch');
    expect(fetch?.attrs.waitsOnUser).toBe(true);
    expect(
      childrenOf(spans, fetch!)
        .filter((p) => p.attrs.waitsOnUser)
        .map((p) => p.name)
    ).toEqual(['login.page', 'login.signin']);
  });

  it('records the account’s YNAB history read, matching and session write', async () => {
    const { spans } = await runWithTimer([maxAccount()]);
    const [account] = spanNamed(spans, 'account');
    expect(childrenOf(spans, account!).map((s) => s.name)).toEqual([
      'fetch',
      'ynab.history',
      'match',
      'write',
    ]);
  });

  it('records a pause before a second account of the same bank and between an account’s windows', async () => {
    // From 2026-01-01 with the 4-month default cap: two windows, so two logins per account.
    // Two 1Password items: accounts on one login share it and never pause.
    const accounts = [
      maxAccount({
        ynabAccountId: 'a1',
        ynabAccountName: 'Card 1',
        itemName: 'Max-A',
        startDate: '2026-01-01',
      }),
      maxAccount({
        ynabAccountId: 'a2',
        ynabAccountName: 'Card 2',
        itemName: 'Max-B',
        startDate: '2026-01-01',
      }),
    ];
    const { spans } = await runWithTimer(accounts, { staggerMs: 45_000 });
    const [job] = spanNamed(spans, 'job');
    const pauses = spanNamed(spans, 'pause');
    const accountIds = new Map(spanNamed(spans, 'account').map((a) => [a.id, a.attrs.accountId]));
    expect(
      pauses.map((p) => [
        p.parentId === job!.id ? 'job' : accountIds.get(p.parentId!),
        durationOf(p),
      ])
    ).toEqual([
      ['a1', 45_000],
      ['job', 45_000],
      ['a2', 45_000],
    ]);
    expect(pauses.every((p) => p.attrs.provider === 'max')).toBe(true);
  });

  it('adds the account’s duration to its account-done event', async () => {
    const { events, spans } = await runWithTimer([maxAccount()]);
    const done = events.find((e) => e.type === 'account-done');
    expect(done?.durationMs).toBe(durationOf(spanNamed(spans, 'account')[0]!));
    expect(done?.durationMs).toBeGreaterThan(0);
  });

  it('adds the duration to an account-error too, and ends the fetch and account spans as errors', async () => {
    const clock = manualClock();
    const failing = progressScraper(clock, {
      success: false,
      errorType: 'invalidPassword',
      errorMessage: 'bad password',
    });
    const { events, spans } = await runWithTimer([maxAccount()], { clock, scraper: failing });
    const failed = events.find((e) => e.type === 'account-error');
    expect(failed?.durationMs).toBe(19_500);
    expect(spanNamed(spans, 'fetch')[0]?.attrs.outcome).toBe('error');
    expect(spanNamed(spans, 'account')[0]?.attrs.outcome).toBe('error');
  });

  it('times an account whose routine rejected outright (the last-resort net)', async () => {
    const clock = manualClock();
    const { events, spans } = await runWithTimer([maxAccount()], {
      clock,
      deps: {
        runAccount: () => {
          clock.tick(250);
          return Promise.reject(new Error('wiring bug'));
        },
      },
    });
    expect(events.find((e) => e.type === 'account-error')?.durationMs).toBe(250);
    expect(spanNamed(spans, 'account')[0]?.attrs.outcome).toBe('error');
  });

  it('on a setup failure, marks the failed step and setup as errors, ends the job, and runs no account', async () => {
    const { spans } = await runWithTimer([maxAccount()], {
      deps: { ynab: ynabPort({ getCategories: () => Promise.reject(new Error('YNAB down')) }) },
    });
    expect(spanNamed(spans, 'setup.ynab.categories')[0]?.attrs.outcome).toBe('error');
    expect(spanNamed(spans, 'setup')[0]?.attrs.outcome).toBe('error');
    expect(spanNamed(spans, 'job')[0]?.endMs).toBeDefined();
    expect(spanNamed(spans, 'account')).toEqual([]);
  });

  it('ends the job span even when a rules file fails to load', async () => {
    const clock = manualClock();
    const timer = createTimingRecorder(clock.now);
    await expect(
      runSyncJob(
        jobSpec({ accounts: [maxAccount()] }),
        jobDeps({ timer, loadProviderRules: () => Promise.reject(new Error('broken rules')) }),
        () => {}
      )
    ).rejects.toThrow('broken rules');
    expect(spanNamed(timer.spans(), 'job')[0]?.endMs).toBeDefined();
    expect(spanNamed(timer.spans(), 'setup.rules')[0]?.attrs.outcome).toBe('error');
  });
});

describe('runSyncJob without a timer', () => {
  it('adds no duration to events; the scraper’s progress callback is passed and ignored', async () => {
    const clock = manualClock();
    const scraper = progressScraper(clock);
    const events: SyncEvent[] = [];
    await runSyncJob(
      jobSpec({ accounts: [maxAccount()] }),
      jobDeps({ scraperFor: () => scraper }),
      (e) => events.push(e)
    );
    expect(events.find((e) => e.type === 'account-done')).not.toHaveProperty('durationMs');
    expect(scraper.progressArgs).toEqual([expect.any(Function)]);
  });
});

describe('fetchWindowVia timings', () => {
  it('records no fetch span for a provider it refuses before any login', async () => {
    const timer = createTimingRecorder(() => 0);
    const parent = timer.start('account');
    await expect(
      fetchWindowVia(
        progressScraper(manualClock()),
        accountInput({ provider: 'notAProvider' }),
        '2026-05-01',
        '2026-05-31',
        parent
      )
    ).rejects.toThrow('cannot sync provider');
    expect(spanNamed(timer.spans(), 'fetch')).toEqual([]);
  });

  it('ends the fetch span as an error when the scraper itself throws', async () => {
    const timer = createTimingRecorder(() => 0);
    const parent = timer.start('account');
    const throwing: ScraperPort = { fetchTransactions: () => Promise.reject(new Error('crashed')) };
    await expect(
      fetchWindowVia(
        throwing,
        accountInput({ provider: 'max' }),
        '2026-05-01',
        '2026-05-31',
        parent
      )
    ).rejects.toThrow('crashed');
    expect(spanNamed(timer.spans(), 'fetch')[0]?.attrs.outcome).toBe('error');
  });

  it('ends the fetch span as an error when the card number matches no scraped card', async () => {
    const timer = createTimingRecorder(() => 0);
    const parent = timer.start('account');
    await expect(
      fetchWindowVia(
        progressScraper(manualClock()),
        accountInput({ provider: 'max', providerAccountNumber: '9999' }),
        '2026-05-01',
        '2026-05-31',
        parent
      )
    ).rejects.toThrow('matches none');
    expect(spanNamed(timer.spans(), 'fetch')[0]?.attrs).toMatchObject({ outcome: 'error' });
    expect(spanNamed(timer.spans(), 'fetch')[0]?.attrs).not.toHaveProperty('rows');
  });

  it('fires onWaiting only when an interactive login stalls past threshold without LOGIN_SUCCESS', async () => {
    let waitingCalls = 0;
    const stalledScraper: ScraperPort = {
      fetchTransactions: (_provider, _start, _end, _item, onProgress) =>
        new Promise((resolve) => {
          onProgress?.('LOGGING_IN');
          setTimeout(() => {
            onProgress?.('LOGIN_SUCCESS');
            resolve({ success: true, accounts: [{ accountNumber: '1234', txns: [] }] });
          }, 40);
        }),
    };
    await fetchWindowVia(
      stalledScraper,
      accountInput({ provider: 'hapoalim', providerAccountNumber: '1234' }),
      '2026-05-01',
      '2026-05-31',
      undefined,
      false,
      { onWaiting: () => waitingCalls++, thresholdMs: 10 }
    );
    expect(waitingCalls).toBe(1);

    let fastCalls = 0;
    await fetchWindowVia(
      progressScraper(manualClock()),
      accountInput({ provider: 'hapoalim', providerAccountNumber: '1234' }),
      '2026-05-01',
      '2026-05-31',
      undefined,
      false,
      { onWaiting: () => fastCalls++, thresholdMs: 50 }
    );
    expect(fastCalls).toBe(0);

    let headlessCalls = 0;
    await fetchWindowVia(
      stalledScraper,
      accountInput({ provider: 'max', providerAccountNumber: '1234' }),
      '2026-05-01',
      '2026-05-31',
      undefined,
      false,
      { onWaiting: () => headlessCalls++, thresholdMs: 10 }
    );
    expect(headlessCalls).toBe(0);
  });
});
