/**
 * A failed Visa Cal sign-in is repeated once, after the same-bank pause, when that login's
 * last recorded attempt succeeded: a rejected password (DECISIONS #96; on 2026-11-14 Cal
 * rejected the saved password 15 minutes after accepting it) or a dashboard that never loaded
 * after an accepted sign-in (DECISIONS #106, 2026-11-16). These pin when the worker signs in
 * again and when it must not.
 */
import { runSyncJob, type ScraperFetchResult, type ScraperPort } from './sync-cli-core.js';
import type { SpanOutcome } from './sync-timings.js';
import type { SyncEvent } from './sync-events.js';
import type { AccountSyncInput } from './run-account-sync.js';
import {
  accountInput,
  jobDeps,
  jobSpec,
  runJob,
  scriptedScraper,
  type JobRun,
} from './test-support/index.js';

const STAGGER_MS = 45_000;

const REJECTED: ScraperFetchResult = {
  success: false,
  errorType: 'invalidPassword',
  errorMessage: '',
  loginCheck: { submitted: true, matchesSaved: true, status: 400 },
};
const SIGNED_IN: ScraperFetchResult = {
  success: true,
  accounts: [{ accountNumber: '7102', txns: [] }],
  loginCheck: { submitted: true, matchesSaved: true, status: 200 },
};
const TIMED_OUT: ScraperFetchResult = {
  success: false,
  errorType: 'timeout',
  errorMessage: 'Navigation timeout of 30000 ms exceeded',
};
/**
 * Measured 2026-11-16 (DECISIONS #106): Cal accepted the sign-in, then its dashboard never wrote
 * sessionStorage `init` within the library's 10 s wait (6.13.0's TIMEOUT text, as the sync screen
 * showed it).
 */
const DASHBOARD_NOT_LOADED: ScraperFetchResult = {
  success: false,
  errorType: 'timeout',
  errorMessage: 'get init data in session storage',
  loginCheck: { submitted: true, matchesSaved: true, status: 200 },
};

const cal = (overrides: Partial<AccountSyncInput> = {}): AccountSyncInput =>
  accountInput({
    ynabAccountId: 'acct-cal',
    ynabAccountName: 'Cal - 7102 (A)',
    provider: 'visaCal',
    itemName: 'Visa-Sam',
    startDate: '2026-05-01', // one window
    ...overrides,
  });

const run = (
  accounts: AccountSyncInput | AccountSyncInput[],
  bank: ScraperPort,
  history: Map<string, SpanOutcome>,
  extra: { isCancelled?: () => boolean; onSleep?: () => void; staggerMs?: number } = {}
): Promise<JobRun> => runJob([accounts].flat(), bank, { history, staggerMs: STAGGER_MS, ...extra });

const lastOk = new Map<string, SpanOutcome>([['Visa-Sam', 'ok']]);
const terminal = (r: JobRun): SyncEvent | undefined =>
  r.events.find((e) => e.type === 'account-done' || e.type === 'account-error');

describe('a rejected Visa Cal sign-in whose last attempt succeeded', () => {
  it('waits the same-bank pause, signs in once more, and the account syncs', async () => {
    const bank = scriptedScraper([REJECTED, SIGNED_IN]);
    const r = await run(cal(), bank, lastOk);

    expect(bank.logins).toEqual(['visaCal/Visa-Sam', 'visaCal/Visa-Sam']);
    expect(r.sleeps).toEqual([STAGGER_MS]);
    expect(terminal(r)?.type).toBe('account-done');
    expect(r.diag.some((l) => l.includes('Visa-Sam') && l.includes('once more'))).toBe(true);
  });

  it('records the rejected attempt, the retry pause and the retry, each with its login check', async () => {
    const r = await run(cal(), scriptedScraper([REJECTED, SIGNED_IN]), lastOk);
    const fetches = r.spans.filter((s) => s.name === 'fetch');
    expect(fetches.map((s) => s.attrs)).toEqual([
      expect.objectContaining({
        outcome: 'error',
        loginSubmitted: true,
        loginMatchesSaved: true,
        loginStatus: 400,
      }),
      expect.objectContaining({ outcome: 'ok', reason: 'retry', loginStatus: 200 }),
    ]);
    expect(fetches[0]!.attrs.reason).toBeUndefined();
    expect(r.spans.filter((s) => s.name === 'pause').map((s) => s.attrs)).toEqual([
      { provider: 'visaCal', reason: 'retry' },
    ]);
  });

  it('a second rejection fails the account with the usual message, after exactly two sign-ins', async () => {
    const bank = scriptedScraper([REJECTED, REJECTED]);
    const r = await run(cal(), bank, lastOk);

    expect(bank.logins).toHaveLength(2);
    expect(terminal(r)).toMatchObject({
      type: 'account-error',
      errorType: 'auth',
      message: expect.stringContaining('Sign-in failed — wrong username or password') as unknown,
    });
  });

  it('a cancel during the pause stops before the second sign-in', async () => {
    let cancelled = false;
    const bank = scriptedScraper([REJECTED, SIGNED_IN]);
    const r = await run(cal(), bank, lastOk, {
      isCancelled: () => cancelled,
      onSleep: () => {
        cancelled = true;
      },
    });

    expect(bank.logins).toHaveLength(1);
    expect(terminal(r)?.type).toBe('account-error');
  });

  it('a later window of the same login may retry after an earlier window signed in', async () => {
    // Six months at Cal's 4-month cap: two windows, so two logins before any retry.
    const bank = scriptedScraper([SIGNED_IN, REJECTED, SIGNED_IN]);
    const r = await run(cal({ startDate: '2025-12-01' }), bank, new Map());

    expect(bank.logins).toHaveLength(3);
    expect(terminal(r)?.type).toBe('account-done');
  });
});

describe('a Visa Cal dashboard that never loaded after an accepted sign-in', () => {
  it('waits the same-bank pause, signs in once more, and the account syncs', async () => {
    const bank = scriptedScraper([DASHBOARD_NOT_LOADED, SIGNED_IN]);
    const r = await run(cal(), bank, lastOk);

    expect(bank.logins).toEqual(['visaCal/Visa-Sam', 'visaCal/Visa-Sam']);
    expect(r.sleeps).toEqual([STAGGER_MS]);
    expect(terminal(r)?.type).toBe('account-done');
    expect(r.spans.filter((s) => s.name === 'pause').map((s) => s.attrs)).toEqual([
      { provider: 'visaCal', reason: 'retry' },
    ]);
  });

  it('logs why it signs in again: the dashboard, not a rejected password', async () => {
    const r = await run(cal(), scriptedScraper([DASHBOARD_NOT_LOADED, SIGNED_IN]), lastOk);
    const line = r.diag.find((l) => l.includes('once more'));
    expect(line).toContain('Visa-Sam');
    expect(line).toContain('dashboard');
    expect(line).not.toContain('rejected');
  });

  it('a second failure fails the account with the Cal-side message, after two sign-ins', async () => {
    const bank = scriptedScraper([DASHBOARD_NOT_LOADED, DASHBOARD_NOT_LOADED]);
    const r = await run(cal(), bank, lastOk);

    expect(bank.logins).toHaveLength(2);
    expect(terminal(r)).toMatchObject({
      type: 'account-error',
      errorType: 'network',
      message: expect.stringMatching(/^Cal accepted the sign-in, but its website/) as unknown,
    });
  });
});

describe('with no same-bank pause configured (staggerMs 0)', () => {
  it('still signs in once more, at once, with no pause span', async () => {
    const bank = scriptedScraper([REJECTED, SIGNED_IN]);
    const r = await run(cal(), bank, lastOk, { staggerMs: 0 });

    expect(bank.logins).toHaveLength(2);
    expect(r.sleeps).toEqual([]);
    expect(r.spans.filter((s) => s.name === 'pause')).toEqual([]);
    expect(terminal(r)?.type).toBe('account-done');
  });
});

describe('when the worker must not sign in again', () => {
  it('the last recorded attempt failed', async () => {
    const bank = scriptedScraper([REJECTED]);
    const r = await run(cal(), bank, new Map([['Visa-Sam', 'error']]));
    expect(bank.logins).toHaveLength(1);
    expect(r.sleeps).toEqual([]);
    expect(terminal(r)?.type).toBe('account-error');
  });

  it('there is no history for the login', async () => {
    const bank = scriptedScraper([REJECTED]);
    await run(cal(), bank, new Map([['Visa-Other', 'ok']]));
    expect(bank.logins).toHaveLength(1);
  });

  it('the failure is not a rejection (a timeout)', async () => {
    const bank = scriptedScraper([TIMED_OUT]);
    await run(cal(), bank, lastOk);
    expect(bank.logins).toHaveLength(1);
  });

  it('the bank is not Visa Cal (an Isracard rejection is never repeated)', async () => {
    const bank = scriptedScraper([
      { success: false, errorType: 'invalidPassword', errorMessage: '' },
    ]);
    await run(
      cal({ provider: 'isracard', itemName: 'Isracard-Sam' }),
      bank,
      new Map([['Isracard-Sam', 'ok']])
    );
    expect(bank.logins).toHaveLength(1);
  });

  it('an earlier retry of the same login failed in this job', async () => {
    // Two cards on one login: the first card's sign-in is rejected twice, and the second card
    // reuses that failed result, so it never signs in at all.
    const bank = scriptedScraper([REJECTED, REJECTED]);
    const r = await run(
      [cal(), cal({ ynabAccountId: 'acct-cal-2', ynabAccountName: 'Cal - 7103 (A)' })],
      bank,
      lastOk
    );
    expect(bank.logins).toHaveLength(2);
    expect(r.events.filter((e) => e.type === 'account-error')).toHaveLength(2);
  });
});

describe('further windows after a failed sign-in (a timeout can be a password Cal rejected)', () => {
  // Twelve months at Cal's 4-month cap: three windows, each its own sign-in.
  const year = (over: Partial<AccountSyncInput> = {}): AccountSyncInput =>
    cal({ startDate: '2025-06-01', ...over });
  const none = new Map<string, SpanOutcome>();
  const sibling = { ynabAccountId: 'acct-cal-2', ynabAccountName: 'Cal - 7102 (B)' };

  it.each([
    ['nothing says the sign-in works', none, [TIMED_OUT, SIGNED_IN, SIGNED_IN], 1],
    ['the last sync failed too', new Map([['Visa-Sam', 'error']] as const), [TIMED_OUT], 1],
    ['the last sync worked, then two failed', lastOk, [TIMED_OUT, TIMED_OUT, SIGNED_IN], 2],
    [
      'the one repeat of a dashboard that never loaded failed',
      lastOk,
      [DASHBOARD_NOT_LOADED, DASHBOARD_NOT_LOADED, SIGNED_IN],
      2,
    ],
  ])('stops when %s', async (_why, history, script, logins) => {
    const bank = scriptedScraper([...script]);
    const r = await run(year(), bank, history);
    expect(bank.logins).toHaveLength(logins);
    expect(terminal(r)?.type).toBe('account-error');
  });

  it('names every window it did not try as missing', async () => {
    const bank = scriptedScraper([SIGNED_IN, DASHBOARD_NOT_LOADED, DASHBOARD_NOT_LOADED]);
    const r = await run(year(), bank, none);
    expect(bank.logins).toHaveLength(3);
    expect(terminal(r)).toMatchObject({
      type: 'account-error',
      missingWindows: [
        { start: '2025-10-01', end: '2026-01-31' },
        { start: '2026-02-01', end: '2026-05-31' },
      ],
    });
  });

  it.each([
    ['an earlier window of this sync', none, [SIGNED_IN, TIMED_OUT, SIGNED_IN]],
    ['the last sync', lastOk, [TIMED_OUT, SIGNED_IN, SIGNED_IN]],
  ])('goes on after one failure when %s signed in', async (_what, history, script) => {
    const bank = scriptedScraper([...script]);
    const r = await run(year(), bank, history);
    expect(bank.logins).toHaveLength(3);
    const error = terminal(r);
    expect(error?.type === 'account-error' && error.missingWindows).toHaveLength(1);
  });

  it('stops at a wrong password, whatever signed in before it', async () => {
    const wrong = { ...REJECTED, loginCheck: { submitted: true, matchesSaved: true, status: 401 } };
    const bank = scriptedScraper([SIGNED_IN, wrong, wrong, SIGNED_IN]);
    const r = await run(year({ provider: 'max', startDate: '2024-06-01' }), bank, none);
    expect(bank.logins).toHaveLength(2);
    expect(terminal(r)).toMatchObject({ type: 'account-error', errorType: 'auth' });
  });

  it('a sign-in that works again clears an earlier card’s failure', async () => {
    const bank = scriptedScraper([TIMED_OUT, SIGNED_IN, TIMED_OUT, SIGNED_IN]);
    const r = await run([year({ endDate: '2025-06-10' }), year(sibling)], bank, none);
    expect(bank.logins).toHaveLength(4);
    const error = r.events.filter((e) => e.type === 'account-error').at(-1);
    expect(error).toMatchObject({ accountId: 'acct-cal-2' });
    expect(error?.missingWindows).toHaveLength(1);
  });

  it.each([
    [
      'one card, in the pause before it signs in again',
      [year()],
      [SIGNED_IN, SIGNED_IN, REJECTED],
      3,
    ],
    [
      'a second card on the login, in its own pause',
      [year({ endDate: '2025-09-30' }), year(sibling)],
      [SIGNED_IN, SIGNED_IN],
      1,
    ],
  ])('a cancel saves nothing for %s', async (_who, accounts, script, sleepsAt) => {
    let cancelled = false;
    const bank = scriptedScraper([...script]);
    const r = await run(accounts, bank, none, {
      isCancelled: () => cancelled,
      onSleep: () => {
        if (bank.logins.length >= sleepsAt) cancelled = true;
      },
    });
    const last = accounts.at(-1)?.ynabAccountId;
    const own = r.events.filter((e) => e.accountId === last);
    expect(own.filter((e) => e.type === 'session')).toEqual([]);
    expect(own.filter((e) => 'missingWindows' in e)).toEqual([]);
  });

  it('a second card on the login makes no sign-in the first one stopped short of', async () => {
    const bank = scriptedScraper([SIGNED_IN, DASHBOARD_NOT_LOADED, DASHBOARD_NOT_LOADED]);
    const r = await run([year(), year(sibling)], bank, none);
    expect(bank.logins).toHaveLength(3);
    const errors = r.events.filter((e) => e.type === 'account-error');
    expect(errors).toHaveLength(2);
    expect(errors[1]?.missingWindows).toEqual(errors[0]?.missingWindows);
  });
});

describe('login history is loaded once, in setup', () => {
  it('a history loader that rejects is no history, not a failed job', async () => {
    const bank = scriptedScraper([REJECTED]);
    const events: SyncEvent[] = [];
    await runSyncJob(
      jobSpec({ accounts: [cal()], staggerMs: STAGGER_MS }),
      jobDeps({
        scraperFor: () => bank,
        loadLoginOutcomes: () => Promise.reject(new Error('disk')),
      }),
      (e) => events.push(e)
    );
    expect(bank.logins).toHaveLength(1);
    expect(events.find((e) => e.type === 'account-error')?.message).toContain('Sign-in failed');
  });

  it('records the load as a setup step', async () => {
    const r = await run(cal(), scriptedScraper([SIGNED_IN]), new Map());
    expect(r.spans.map((s) => s.name)).toContain('setup.loginHistory');
  });
});
