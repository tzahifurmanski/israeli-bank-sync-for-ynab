/**
 * Accounts on one bank login share it (DECISIONS #99). A login returns every card on it, so the
 * first account on a login signs in for each of its windows, and every later account on that
 * login picks its own card from the same result: no second browser, no 45 s pause, and one
 * less sign-in for a bank that blocks automation by IP.
 */
import type { ScraperFetchResult, ScraperPort } from './sync-cli-core.js';
import type { AccountSyncInput } from './run-account-sync.js';
import { summarizeSpans, type TimingSpan } from './sync-timings.js';
import type { SyncEvent } from './sync-events.js';
import type { ScrapedTransaction } from '../../mcp-servers/israeli-banks/src/types.js';
import {
  accountInput,
  runJob,
  scrapedTxn,
  scriptedScraper,
  type JobRun,
} from './test-support/index.js';

const STAGGER_MS = 45_000;

const card = (
  id: string,
  itemName: string,
  cardNumber: string,
  overrides: Partial<AccountSyncInput> = {}
): AccountSyncInput =>
  accountInput({
    ynabAccountId: id,
    ynabAccountName: id,
    provider: 'isracard',
    itemName,
    providerAccountNumber: cardNumber,
    startDate: '2026-05-01', // one window
    ...overrides,
  });

const charge = (description: string, amount: number): ScrapedTransaction =>
  scrapedTxn({ description, chargedAmount: amount, originalAmount: amount });

/** One sign-in's answer: every card on the login, each with rows of its own. */
const LOGIN_A: ScraperFetchResult = {
  success: true,
  accounts: [
    { accountNumber: '3331', txns: [charge('Card one shop', -11)] },
    { accountNumber: '3332', txns: [charge('Card two shop', -22), charge('Card two cafe', -23)] },
    { accountNumber: '3333', txns: [] },
  ],
};
const LOGIN_B: ScraperFetchResult = {
  success: true,
  accounts: [{ accountNumber: '4441', txns: [charge('Card four shop', -44)] }],
};
const REJECTED: ScraperFetchResult = {
  success: false,
  errorType: 'invalidPassword',
  errorMessage: '',
};

const run = runJob;

/** Each account's terminal event, by account id. */
const outcomes = (r: JobRun): Record<string, SyncEvent> =>
  Object.fromEntries(
    r.events
      .filter((e) => e.type === 'account-done' || e.type === 'account-error')
      .map((e) => [e.accountId, e])
  );

const fetchSpans = (r: JobRun): TimingSpan[] => r.spans.filter((s) => s.name === 'fetch');

const THREE_CARDS = [
  card('A1', 'Isracard-A', '3331'),
  card('A2', 'Isracard-A', '3332'),
  card('A3', 'Isracard-A', '3333'),
];

describe('three cards on one login', () => {
  it('signs in once, and each card gets its own rows', async () => {
    const bank = scriptedScraper([LOGIN_A]);
    const r = await run(THREE_CARDS, bank);

    expect(bank.logins).toEqual(['isracard/Isracard-A']);
    expect(outcomes(r)).toMatchObject({
      A1: { type: 'account-done', fetched: 1 },
      A2: { type: 'account-done', fetched: 2 },
      A3: { type: 'account-done', fetched: 0 },
    });
  });

  it('pauses before none of the later cards, and the run counts one login', async () => {
    const r = await run(THREE_CARDS, scriptedScraper([LOGIN_A]));

    expect(r.sleeps).toEqual([]);
    expect(fetchSpans(r)).toHaveLength(1);
    expect(summarizeSpans(r.spans, 0).counts).toEqual({ accounts: 3, logins: 1, pauses: 0 });
  });

  it('says in the server log which account reused the sign-in', async () => {
    const r = await run(THREE_CARDS, scriptedScraper([LOGIN_A]));
    const reuse = r.diag.filter((l) => l.includes('reusing'));

    expect(reuse).toHaveLength(2);
    expect(reuse[0]).toContain('Isracard-A');
    expect(reuse[0]).toContain('A2');
  });

  /** A bank that answers every sign-in the same way, counting them. */
  const counting = (answer: () => Promise<ScraperFetchResult>): ScraperPort & { calls: number } => {
    const bank = {
      calls: 0,
      fetchTransactions: (): Promise<ScraperFetchResult> => {
        bank.calls += 1;
        return answer();
      },
    };
    return bank;
  };

  it.each([
    ['rejects the sign-in', 'Sign-in failed', () => Promise.resolve(REJECTED)],
    ['throws', 'browser crashed', () => Promise.reject(new Error('browser crashed'))],
  ])(
    'a bank that %s fails every card with the same message, after one sign-in',
    async (_name, message, answer) => {
      const bank = counting(answer);
      const r = await run(THREE_CARDS, bank);

      expect(bank.calls).toBe(1);
      const errors = Object.values(outcomes(r));
      expect(errors.map((e) => e.type)).toEqual([
        'account-error',
        'account-error',
        'account-error',
      ]);
      expect(new Set(errors.map((e) => e.message)).size).toBe(1);
      expect(errors[0]!.message).toContain(message);
    }
  );

  it('a card the login does not return fails alone, and the login is still recorded as a success', async () => {
    const r = await run(
      [card('A1', 'Isracard-A', '3331'), card('A9', 'Isracard-A', '9999')],
      scriptedScraper([LOGIN_A])
    );

    expect(outcomes(r)).toMatchObject({
      A1: { type: 'account-done' },
      A9: { type: 'account-error', message: expect.stringContaining('matches none') as unknown },
    });
    expect(fetchSpans(r).map((s) => s.attrs.outcome)).toEqual(['ok']);
  });
});

describe('two logins of one bank', () => {
  it('pauses once, before the second login, and never before a card that shares the first', async () => {
    const bank = scriptedScraper([LOGIN_A, LOGIN_B]);
    const r = await run(
      [
        card('A1', 'Isracard-A', '3331'),
        card('A2', 'Isracard-A', '3332'),
        card('B1', 'Isracard-B', '4441'),
      ],
      bank
    );

    expect(bank.logins).toEqual(['isracard/Isracard-A', 'isracard/Isracard-B']);
    expect(r.sleeps).toEqual([STAGGER_MS]);
    expect(Object.values(outcomes(r)).map((e) => e.type)).toEqual([
      'account-done',
      'account-done',
      'account-done',
    ]);
  });

  it('a later card reuses every window of a long lookback, and only the first card pauses between them', async () => {
    // Six months at a 4-month cap: two windows, so the first card signs in twice. The first
    // window has no rows, so every row counted comes from the second.
    const long = { startDate: '2025-12-01' };
    const earlier: ScraperFetchResult = {
      success: true,
      accounts: [
        { accountNumber: '3331', txns: [] },
        { accountNumber: '3332', txns: [] },
      ],
    };
    const bank = scriptedScraper([earlier, LOGIN_A]);
    const r = await run(
      [card('A1', 'Isracard-A', '3331', long), card('A2', 'Isracard-A', '3332', long)],
      bank
    );

    expect(bank.logins).toHaveLength(2);
    expect(r.sleeps).toEqual([STAGGER_MS]);
    expect(outcomes(r)).toMatchObject({
      A1: { type: 'account-done', fetched: 1 },
      A2: { type: 'account-done', fetched: 2 },
    });
  });
});

describe('what is never shared', () => {
  it('accounts of a provider the worker cannot sign in to stay apart, so the second still pauses (DECISIONS #73)', async () => {
    const r = await run(
      [
        accountInput({ ynabAccountId: 'x1', provider: 'notAProvider' }),
        accountInput({ ynabAccountId: 'x2', provider: 'notAProvider' }),
      ],
      scriptedScraper([])
    );

    // The pause comes before the second account starts (a job-level span), as before, so a
    // cancel during it still ends that account as cancelled, not as a failed fetch.
    const [job] = r.spans.filter((s) => s.name === 'job');
    expect(r.spans.filter((s) => s.name === 'pause').map((s) => s.parentId)).toEqual([job!.id]);
    expect(Object.values(outcomes(r)).map((e) => e.type)).toEqual([
      'account-error',
      'account-error',
    ]);
  });

  it('a later card asked for a window the first card never fetched pauses first, then signs in', async () => {
    const bank = scriptedScraper([LOGIN_A, LOGIN_A]);
    const windows: Record<string, [string, string]> = {
      A1: ['2026-05-01', '2026-05-31'],
      A2: ['2026-04-01', '2026-04-30'],
    };
    const r = await run(
      [card('A1', 'Isracard-A', '3331'), card('A2', 'Isracard-A', '3332')],
      bank,
      {
        runAccount: async (input, deps, emit) => {
          const [start, end] = windows[input.ynabAccountId]!;
          await deps.fetchWindow(input, start, end);
          emit({ v: 1, accountId: input.ynabAccountId, type: 'account-done' });
          return {
            accountId: input.ynabAccountId,
            stats: { fetched: 0, matched: 0, neu: 0, pending: 0, skipped: 0 },
          };
        },
      }
    );

    expect(bank.logins).toHaveLength(2);
    expect(r.sleeps).toEqual([STAGGER_MS]);
  });
});

describe('with the rejected Visa Cal sign-in retry (DECISIONS #96)', () => {
  const cal = (id: string, cardNumber: string): AccountSyncInput =>
    card(id, 'Visa-Sam', cardNumber, { provider: 'visaCal' });
  const CAL_SIGNED_IN: ScraperFetchResult = {
    success: true,
    accounts: [
      { accountNumber: '7102', txns: [charge('Cal shop', -12)] },
      { accountNumber: '7103', txns: [] },
    ],
  };

  it('a later card on the login takes the retry’s result, not the rejection', async () => {
    const bank = scriptedScraper([REJECTED, CAL_SIGNED_IN]);
    const r = await run([cal('C1', '7102'), cal('C2', '7103')], bank, {
      history: new Map([['Visa-Sam', 'ok']]),
    });

    expect(bank.logins).toHaveLength(2);
    expect(r.sleeps).toEqual([STAGGER_MS]); // the retry's pause only
    expect(outcomes(r)).toMatchObject({
      C1: { type: 'account-done', fetched: 1 },
      C2: { type: 'account-done', fetched: 0 },
    });
  });
});
