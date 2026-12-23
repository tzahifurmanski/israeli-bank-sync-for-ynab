/**
 * What the worker logs about a job (DECISIONS #173): the raw failure beside the message the
 * person reads, and each thing that used to end as "0 rows" or a shorter list with no word said.
 */
import { runInLanes, type ScraperFetchResult } from './sync-cli-core.js';
import { ConfigFileError } from './config-files.js';
import { createTimingRecorder, NO_SPAN } from './sync-timings.js';
import { stepWatcher } from './step-log.js';
import { currentTrace } from './trace-context.js';
import {
  accountInput,
  itemAt,
  jobDeps,
  jobSpec,
  runJob,
  scrapedTxn,
  scriptedScraper,
  workerLogRecorder,
  ynabPort,
  ynabTx,
  type WorkerLogged,
} from './test-support/index.js';

const of = (logged: readonly WorkerLogged[], event: string): WorkerLogged[] =>
  logged.filter((l) => l.event === event);
const only = (logged: readonly WorkerLogged[], event: string): WorkerLogged['fields'] => {
  const found = of(logged, event);
  expect(found).toHaveLength(1);
  return itemAt(found, 0).fields;
};

const SIGNED_IN: ScraperFetchResult = {
  success: true,
  accounts: [{ accountNumber: '7101', txns: [scrapedTxn()] }],
};

/** Both kinds of job, with what a check needs to run. */
const KINDS = [
  ['sync', {}],
  ['check', { kind: 'check', checksDir: '/tmp/checks' }],
] as const;
const checkDeps = { writeCheck: () => Promise.resolve() };

describe('a failed sign-in', () => {
  it('keeps what the scraper said beside the message the person reads', async () => {
    const thrown = new Error('waiting for selector failed');
    const run = await runJob(
      [accountInput({ itemName: 'Max-A' })],
      scriptedScraper([
        { success: false, errorType: 'timeout', errorMessage: thrown.message, thrown },
      ])
    );
    expect(only(run.logged, 'bank.fetch_failed')).toMatchObject({
      provider: 'max',
      accountId: 'acct-1',
      code: 'BANK_FETCH_FAILED',
      error: thrown,
      attrs: { scraperError: 'timeout', login: 'Max-A' },
    });
    expect(only(run.logged, 'worker.account_failed')).toMatchObject({
      provider: 'max',
      accountId: 'acct-1',
      code: 'ACCOUNT_FAILED',
    });
  });

  it('is recorded from its text when the scraper threw nothing', async () => {
    const run = await runJob(
      [accountInput()],
      scriptedScraper([{ success: false, errorType: 'generic', errorMessage: 'the raw text' }])
    );
    expect(only(run.logged, 'bank.fetch_failed')).toMatchObject({ error: 'the raw text' });
  });

  it('says when the worker may sign in once more, on each attempt', async () => {
    const rejected: ScraperFetchResult = {
      success: false,
      errorType: 'invalidPassword',
      errorMessage: 'INVALID_PASSWORD',
    };
    const run = await runJob(
      [accountInput({ provider: 'visaCal', itemName: 'Cal-A' })],
      scriptedScraper([rejected, SIGNED_IN]),
      { history: new Map([['Cal-A', 'ok']]) }
    );
    expect(only(run.logged, 'bank.fetch_failed').attrs).toMatchObject({ retryable: 'rejected' });
    expect(of(run.logged, 'worker.account_failed')).toEqual([]);
  });
});

describe('what a bank gave back with a part missing', () => {
  it('a sign-in that lists no account is said, not only counted as no rows', async () => {
    const run = await runJob(
      [accountInput({ itemName: 'Max-A' })],
      scriptedScraper([{ success: true, accounts: [] }]),
      { spec: {} }
    );
    expect(of(run.logged, 'bank.no_account').length).toBeGreaterThan(0);
    expect(itemAt(of(run.logged, 'bank.no_account'), 0).fields).toMatchObject({
      provider: 'max',
      accountId: 'acct-1',
      code: 'BANK_NO_ACCOUNT',
      attrs: { login: 'Max-A' },
    });
  });

  it('says so too when the card it looks for makes that an error in the configuration', async () => {
    const run = await runJob(
      [accountInput({ providerAccountNumber: '7103' })],
      scriptedScraper([{ success: true, accounts: [] }])
    );
    expect(only(run.logged, 'bank.no_account').code).toBe('BANK_NO_ACCOUNT');
    expect(only(run.logged, 'worker.account_failed').attrs).toMatchObject({ errorType: 'config' });
  });

  it('counts the rows dated after the window that were left out', async () => {
    const run = await runJob(
      [accountInput()],
      scriptedScraper([
        {
          success: true,
          accounts: [{ accountNumber: '7101', txns: [], rowsAfterEnd: 3 }],
        },
      ])
    );
    expect(only(run.logged, 'bank.rows_after_window').attrs).toEqual({ count: 3 });
    expect(of(run.logged, 'bank.entries_dropped')).toEqual([]);
  });

  it('counts the bills, the off-cycle debits and the billing days it could not read', async () => {
    const { log, logged } = workerLogRecorder();
    const acct = accountInput({ provider: 'isracard', itemName: 'Isracard-A' });
    const bill = { billingDate: '2026-05-31T21:00:00.000Z', shekel: '10', dollar: 0, euro: 0 };
    await runInLanes(
      jobSpec({ kind: 'check', accounts: [acct] }),
      jobDeps({
        log,
        scraperFor: () =>
          scriptedScraper([
            {
              success: true,
              accounts: [
                {
                  accountNumber: '7101',
                  txns: [
                    scrapedTxn(),
                    scrapedTxn({ processedDate: 'one day' }),
                    // A charge still pending has no bill yet, so its day is not missing.
                    scrapedTxn({ processedDate: 'one day', status: 'pending' }),
                  ],
                  bills: [bill, { ...bill, billingDate: 'soon' }],
                  offCycleDebits: [{ date: 'later', shekel: 5 }],
                },
              ],
            },
          ]),
      }),
      () => {},
      NO_SPAN,
      async (a, ctx) => {
        await ctx.fetchWindow(a, '2026-05-01', '2026-05-31', { keepAllRows: true });
      },
      { loginOutcomes: new Map() }
    );
    expect(of(logged, 'bank.entries_dropped').map((l) => l.fields.attrs)).toEqual([
      { what: 'billing days of rows', count: 1 },
      { what: 'bills', count: 1 },
      { what: 'off-cycle debits', count: 1 },
    ]);
  });

  it('keeps every row but one with no readable date, which it counts without naming it', async () => {
    const { log, logged } = workerLogRecorder();
    const acct = accountInput({ provider: 'isracard', itemName: 'Isracard-A' });
    const { processedDate: _none, ...unbilled } = scrapedTxn({ date: 'some day' });
    let rows: unknown[] = [];
    await runInLanes(
      jobSpec({ kind: 'check', accounts: [acct] }),
      jobDeps({
        log,
        scraperFor: () =>
          scriptedScraper([
            {
              success: true,
              accounts: [
                {
                  accountNumber: '7101',
                  txns: [
                    // First, and with no billing day: it must not shift the rows after it.
                    { ...unbilled, description: 'Undated' } as ReturnType<typeof scrapedTxn>,
                    scrapedTxn({ processedDate: 'one day' }),
                    scrapedTxn({ description: 'Shop B' }),
                  ],
                },
              ],
            },
          ]),
      }),
      () => {},
      NO_SPAN,
      async (a, ctx) => {
        rows = (await ctx.fetchWindow(a, '2026-05-01', '2026-05-31', { keepAllRows: true })).rows;
      },
      { loginOutcomes: new Map() }
    );
    expect(rows).toMatchObject([
      { description: 'Shop' },
      { description: 'Shop B', billingDate: '2026-05-10' },
    ]);
    // The row left out is not counted again as one with no billing day.
    expect(of(logged, 'bank.entries_dropped').map((l) => l.fields.attrs)).toEqual([
      { what: 'rows with no readable date', count: 1 },
      { what: 'billing days of rows', count: 1 },
    ]);
    expect(JSON.stringify(logged)).not.toContain('Undated');
  });

  it('leaves out and counts a row outside the window it cannot read, and pairs the rest', async () => {
    const { log, logged } = workerLogRecorder();
    const acct = accountInput({ provider: 'isracard', itemName: 'Isracard-A' });
    const { processedDate: _none, ...unbilled } = scrapedTxn({ date: '2026-04-20T00:00:00.000Z' });
    let rows: unknown[] = [];
    await runInLanes(
      jobSpec({ kind: 'check', accounts: [acct] }),
      jobDeps({
        log,
        scraperFor: () =>
          scriptedScraper([
            {
              success: true,
              accounts: [
                {
                  accountNumber: '7101',
                  txns: [
                    // First, and with no billing day: it must not shift the rows after it.
                    { ...unbilled, description: null } as unknown as ReturnType<typeof scrapedTxn>,
                    scrapedTxn({ processedDate: 'one day' }),
                    scrapedTxn({ description: 'Shop B' }),
                  ],
                },
              ],
            },
          ]),
      }),
      () => {},
      NO_SPAN,
      async (a, ctx) => {
        rows = (await ctx.fetchWindow(a, '2026-05-01', '2026-05-31', { keepAllRows: true })).rows;
      },
      { loginOutcomes: new Map() }
    );
    expect(rows).toMatchObject([{ description: 'Shop' }, { description: 'Shop B' }]);
    expect(of(logged, 'bank.entries_dropped').map((l) => l.fields.attrs)).toEqual([
      { what: 'rows outside the window', count: 1 },
      { what: 'billing days of rows', count: 1 },
    ]);
  });

  it('still fails a plain fetch that holds a row it cannot read, whatever its date', async () => {
    const nameless = { description: null } as unknown as Partial<ReturnType<typeof scrapedTxn>>;
    const run = await runJob(
      [accountInput()],
      scriptedScraper([
        {
          success: true,
          accounts: [
            {
              accountNumber: '7101',
              txns: [scrapedTxn({ date: '2020-01-01T00:00:00.000Z', ...nameless })],
            },
          ],
        },
      ])
    );
    expect(of(run.logged, 'worker.account_failed')).toHaveLength(1);
    expect(of(run.logged, 'bank.entries_dropped')).toEqual([]);
  });

  it('still fails a plain fetch that holds a row with no readable date', async () => {
    const run = await runJob(
      [accountInput()],
      scriptedScraper([
        {
          success: true,
          accounts: [{ accountNumber: '7101', txns: [scrapedTxn({ date: 'some day' })] }],
        },
      ])
    );
    expect(of(run.logged, 'worker.account_failed')).toHaveLength(1);
    expect(of(run.logged, 'bank.entries_dropped')).toEqual([]);
  });

  it('says nothing about a bank that gave everything', async () => {
    const run = await runJob([accountInput()], scriptedScraper([SIGNED_IN]));
    expect(run.logged.filter((l) => l.event.startsWith('bank.'))).toEqual([]);
  });
});

describe.each(KINDS)('a %s job that could not prepare', (_kind, spec) => {
  const run = (deps: Parameters<typeof jobDeps>[0]) =>
    runJob([accountInput()], scriptedScraper([SIGNED_IN]), {
      spec,
      deps: { ...checkDeps, ...deps },
    });

  it('names the rules file it could not use', async () => {
    const error = new ConfigFileError('provider-rules', 'is broken');
    const { logged } = await run({ loadProviderRules: () => Promise.reject(error) });
    expect(only(logged, 'worker.setup_failed')).toMatchObject({
      code: 'WORKER_SETUP_FAILED',
      error,
      attrs: { stage: 'rules' },
    });
  });

  it('keeps the error of a YNAB read that failed for the whole job', async () => {
    const error = new Error('fetch failed', { cause: new Error('ECONNRESET') });
    const { logged } = await run({
      ynab: ynabPort({ getAccounts: () => Promise.reject(error) }),
    });
    expect(only(logged, 'worker.setup_failed')).toMatchObject({ error, attrs: { stage: 'ynab' } });
  });

  it('says that the sign-in history could not be read, and goes on', async () => {
    const error = new Error('disk');
    const { logged } = await run({ loadLoginOutcomes: () => Promise.reject(error) });
    expect(only(logged, 'worker.history_unreadable')).toMatchObject({ error });
    expect(of(logged, 'worker.setup_failed')).toEqual([]);
  });
});

it('a check that fails keeps the thrown error beside its message', async () => {
  const error = new Error('disk full', { cause: new Error('ENOSPC') });
  const { logged } = await runJob([accountInput()], scriptedScraper([SIGNED_IN]), {
    spec: { kind: 'check', checksDir: '/tmp/checks' },
    deps: {
      writeCheck: () => Promise.reject(error),
      ynab: ynabPort({
        getAccounts: () =>
          Promise.resolve({
            accounts: [
              {
                id: 'acct-1',
                name: 'Max - 7101',
                closed: false,
                deleted: false,
                transfer_payee_id: 'tp-1',
                cleared_balance: 0,
              },
            ],
          }),
      }),
    },
  });
  expect(only(logged, 'worker.account_failed')).toMatchObject({ error, accountId: 'acct-1' });
});

it('an error outside an account sync is logged for that account', async () => {
  const error = new Error('bug');
  const { logged } = await runJob([accountInput()], scriptedScraper([]), {
    runAccount: () => Promise.reject(error),
  });
  expect(only(logged, 'worker.account_failed')).toMatchObject({ error });
});

it('every bank whose accounts stopped is logged, not only the first', async () => {
  const accounts = ['max', 'hapoalim'].flatMap((provider) =>
    ['a', 'b'].map((n) =>
      accountInput({ provider, ynabAccountId: `${provider}-${n}`, itemName: `${provider}-${n}` })
    )
  );
  const { log, logged } = workerLogRecorder();
  let lane = 0;
  await expect(
    runJob(accounts, scriptedScraper([SIGNED_IN, SIGNED_IN]), {
      deps: { log, sleep: () => Promise.reject(new Error(`no clock ${(lane += 1)}`)) },
    })
  ).rejects.toThrow('no clock 1'); // the job still fails with the first bank's error
  expect(
    of(logged, 'worker.lane_failed').map(({ fields }) => [fields.provider, String(fields.error)])
  ).toEqual([
    ['max', 'Error: no clock 1'],
    ['hapoalim', 'Error: no clock 2'],
  ]);
});

it('counts what matching did, by the rule that decided each row', async () => {
  const { logged } = await runJob(
    [accountInput()],
    scriptedScraper([
      {
        success: true,
        accounts: [
          {
            accountNumber: '7101',
            txns: [scrapedTxn(), scrapedTxn({ chargedAmount: -99, description: 'Other' })],
          },
        ],
      },
    ]),
    {
      deps: {
        ynab: ynabPort({
          getTransactions: (_budget, options) =>
            Promise.resolve({
              transactions: options?.accountId
                ? [ynabTx({ date: '2026-05-10', amount: -10_000, cleared: 'cleared' })]
                : [],
            }),
        }),
      },
    }
  );
  expect(only(logged, 'match.completed')).toMatchObject({
    msg: '[sync] max/acct-1: compared 2 bank row(s) with YNAB, 1 new',
    provider: 'max',
    accountId: 'acct-1',
    attrs: { rules: 'clearedDateAmount=1', fetched: 2, matched: 1, new: 1, pending: 0 },
  });
});

it('names no rule when no row had a match', async () => {
  const { logged } = await runJob([accountInput()], scriptedScraper([SIGNED_IN]));
  expect(only(logged, 'match.completed').attrs).toMatchObject({ rules: undefined, new: 1 });
});

it("an account's YNAB read is inside that account's step", async () => {
  const { log, logged } = workerLogRecorder();
  const spans = new Map<string, string | undefined>();
  const trace: WorkerLogged[] = [];
  let read: { traceId?: string; parent?: string } = {};
  const timer = createTimingRecorder(
    () => 0,
    stepWatcher((event, fields) => {
      log(event, fields);
      trace.push({ event, fields });
      if (event === 'worker.step_started') {
        const attrs = fields.attrs as { step?: string } | undefined;
        if (attrs?.step) spans.set(attrs.step, currentTrace()?.spanId);
      }
    })
  );
  await runJob([accountInput()], scriptedScraper([SIGNED_IN]), {
    deps: {
      timer,
      ynab: ynabPort({
        getTransactions: (_budget, options) => {
          const at = currentTrace();
          if (options?.accountId && at) read = { traceId: at.traceId, parent: at.spanId };
          return Promise.resolve({ transactions: [] });
        },
      }),
    },
  });
  expect(read.parent).toBeDefined();
  expect(read.parent).toBe(spans.get('ynab.history'));
  expect(of(logged, 'worker.step_started').length).toBeGreaterThan(3);
});
