import { runAccountSync, type AccountSyncInput, type AccountSyncDeps } from './run-account-sync.js';
import { classifyProviderRows, resolveDirectives, type ProviderRules } from './provider-rules.js';
import { providerKey } from './matcher.js';
import {
  buildDecisionLookup,
  DECISION_SCHEMA_VERSION,
  EMPTY_DECISION_LOOKUP,
  isFallbackKey,
  type SyncDecision,
} from './sync-decisions.js';
import type { SyncEvent, SyncErrorType } from './sync-events.js';
import type { DateWindow } from './sync-windows.js';
import { candidateRow, itemAt, providerTx, session as sessionOf } from './test-support/index.js';
import { indexAccounts } from './account-names.js';
import type {
  ProviderTransaction,
  ResolvedRowDirective,
  SplitShape,
  YnabTransaction,
  SyncSession,
} from './types.js';

const NOW = Date.parse('2026-05-31T12:00:00.000Z'); // "today" = 2026-05-31

function makeInput(over: Partial<AccountSyncInput> = {}): AccountSyncInput {
  return {
    ynabAccountId: 'acct-1',
    ynabAccountName: 'Max - 7101',
    provider: 'max',
    startDate: '2026-05-01',
    maxMonths: 4,
    ...over,
  };
}

interface DepsState {
  written: SyncSession[];
  fetchCalls: Array<{ start: string; end: string }>;
}

// This file's default fetched row. Deliberately NOT the shared `providerTx` default — many
// tests below build a companion hand-rolled YNAB transaction dated 2026-05-10 to (not-)match
// it (pending-tier date/amount matching), so the date in particular is load-bearing across the
// file, not merely cosmetic. Delegates to the shared builder for the type shape/merge behavior.
function makeTx(over: Partial<ProviderTransaction> = {}): ProviderTransaction {
  return providerTx({
    date: '2026-05-10',
    amount: -100,
    description: 'Cafe',
    identifier: 'tx-1',
    ...over,
  });
}

// An id-less row, matching makeTx()'s other defaults. Built as a fresh literal (not
// `makeTx({ identifier: undefined })`) because `exactOptionalPropertyTypes` forbids
// assigning `undefined` to an optional `string` field — the whole point of this fixture
// is a row that's genuinely MISSING the field, not one carrying an explicit `undefined`.
function makeIdLessTx(
  over: Partial<Omit<ProviderTransaction, 'identifier'>> = {}
): ProviderTransaction {
  return { date: '2026-05-10', amount: -100, description: 'Cafe', type: 'normal', ...over };
}

function makeDeps(over: Partial<AccountSyncDeps>, state: DepsState): AccountSyncDeps {
  return {
    fetchWindow: async (_input, start, end) => {
      state.fetchCalls.push({ start, end });
      return [makeTx()];
    },
    getYnabTransactions: async () => [],
    payeeCategoryMap: new Map(),
    categories: [],
    existingPayees: [],
    payeeAliases: new Map(),
    splitShapes: new Map(),
    decisions: EMPTY_DECISION_LOOKUP,
    writeSession: async (s) => {
      state.written.push(s);
      return `/tmp/${s.id}.json`;
    },
    now: NOW,
    ...over,
  };
}

function collect(): { events: SyncEvent[]; onEvent: (e: SyncEvent) => void } {
  const events: SyncEvent[] = [];
  return { events, onEvent: (e) => events.push(e) };
}

function freshState(): DepsState {
  return { written: [], fetchCalls: [] };
}

// A partly synced session with nothing fetched yet, for tests of a retry that need only a named
// prior: the retry must always name the session it completes (and its exact missing dates).
function emptyPrior(
  missing: DateWindow[],
  succeededWindows: DateWindow[] = [],
  provider = 'max'
): Partial<AccountSyncDeps> {
  return {
    loadPriorSession: async () => ({
      status: 'ok',
      session: sessionOf({
        id: 'prior',
        provider,
        partialSync: { succeededWindows, missingWindows: missing, fetchedRows: [] },
      }),
    }),
  };
}

describe('runAccountSync', () => {
  it('runs the happy path: fetch → match → write a session, returning its id + stats', async () => {
    const state = freshState();
    const { onEvent } = collect();
    const res = await runAccountSync(makeInput(), makeDeps({}, state), onEvent);

    expect(res.error).toBeUndefined();
    expect(res.sessionId).toBeDefined();
    expect(res.stats).toEqual({ fetched: 1, matched: 0, neu: 1, pending: 0, skipped: 0 });

    expect(state.written).toHaveLength(1);
    const session = state.written[0]!;
    expect(session.ynabAccountId).toBe('acct-1');
    expect(session.provider).toBe('max');
    expect(session.status).toBe('pending_review');
    expect(session.fetchDateRange).toEqual({ start: '2026-05-01', end: '2026-05-31' }); // end defaulted to today
    expect(session.stats.new).toBe(1);
    // The session id is derived from `deps.now` (seconds-granular, injected — not a second,
    // uncontrolled wall-clock read inside session creation), so its value is exact and pinned.
    expect(session.id).toBe('2026-05-31T12-00-00_max_7101');
    expect(res.sessionId).toBe(session.id);
  });

  it('applies learned payee aliases to the written session', async () => {
    const state = freshState();
    const { onEvent } = collect();
    await runAccountSync(
      makeInput(),
      makeDeps(
        {
          fetchWindow: async () => [makeTx({ description: 'בי דראגסטורס אשדוד' })],
          // key is the normalized bank description → preferred payee name
          payeeAliases: new Map([['בי דראגסטורס אשדוד', 'BE']]),
        },
        state
      ),
      onEvent
    );
    expect(state.written[0]!.newTransactions[0]!.payeeName).toBe('BE');
  });

  it('applies category-convention rules to the written session (standalone PR3)', async () => {
    const state = freshState();
    const { onEvent } = collect();
    await runAccountSync(
      makeInput(),
      makeDeps(
        {
          fetchWindow: async () => [makeTx({ description: 'רולדין תל אביב' })],
          categories: [
            {
              groupName: 'Variable Expenses',
              groupId: 'grp-var',
              categories: [
                {
                  id: 'cat-dining',
                  name: 'Going out/Dining Out',
                  fullName: 'Variable Expenses / Going out/Dining Out',
                },
              ],
            },
          ],
          categoryRules: { rules: [{ pattern: 'רולדין', categoryName: 'Going out/Dining Out' }] },
        },
        state
      ),
      onEvent
    );
    const row = state.written[0]!.newTransactions[0]!;
    expect(row.categoryId).toBe('cat-dining');
    expect(row.categorySuggestion).toMatchObject({ source: 'rule', confidence: 'medium' });
  });

  it('threads AccountSyncDeps.splitShapes into the written session', async () => {
    const state = freshState();
    const { onEvent } = collect();
    const shape: SplitShape = {
      payeeName: 'cafe',
      originalPayeeName: 'Cafe',
      lines: [
        { categoryId: 'cat-a', categoryName: 'A', amount: -50000, memo: null },
        { categoryId: 'cat-b', categoryName: 'B', amount: -50000, memo: null },
      ],
      total: -100000,
      date: '2026-05-01',
      count: 3,
    };
    await runAccountSync(
      makeInput(),
      makeDeps({ splitShapes: new Map([['cafe', shape]]) }, state),
      onEvent
    );
    expect(state.written[0]!.splitShapes).toEqual([shape]);
  });

  it('emits phases in order and a final account-done carrying the counts', async () => {
    const state = freshState();
    const { events, onEvent } = collect();
    const res = await runAccountSync(makeInput(), makeDeps({}, state), onEvent);

    const phases = events.filter((e) => e.type === 'phase').map((e) => e.phase);
    expect(phases).toEqual(['connect', 'fetch', 'match', 'categorize']);

    // every event is tagged with the account + protocol version
    for (const e of events) {
      expect(e.accountId).toBe('acct-1');
      expect(e.v).toBe(1);
    }

    const last = events[events.length - 1]!;
    expect(last.type).toBe('account-done');
    expect(last).toMatchObject({
      fetched: 1,
      matched: 0,
      neu: 1,
      pending: 0,
      sessionId: res.sessionId,
    });

    // a counts event carries the match results
    const matchCounts = events.find((e) => e.type === 'counts' && e.matched !== undefined);
    expect(matchCounts).toMatchObject({ matched: 0, neu: 1, pending: 0 });
  });

  it('matches against the injected YNAB transactions (matched, not new)', async () => {
    const state = freshState();
    const { onEvent } = collect();
    const ynab: YnabTransaction = {
      id: 'y1',
      date: '2026-05-10',
      amount: -100000, // -100 currency × 1000 milliunits
      payee_name: 'Cafe',
      memo: null,
      import_id: null,
      cleared: 'cleared',
    };
    const res = await runAccountSync(
      makeInput(),
      makeDeps({ getYnabTransactions: async () => [ynab] }, state),
      onEvent
    );
    expect(res.stats).toMatchObject({ fetched: 1, matched: 1, neu: 0, pending: 0 });
    expect(state.written[0]!.stats.new).toBe(0);
  });

  it('matches by import_id through the account provider even when the amount was edited in YNAB', async () => {
    const state = freshState();
    const { onEvent } = collect();
    // makeTx() (the default fetched row) has identifier 'tx-1'; makeInput() has provider 'max' —
    // so this row carries the LEGACY id 'ys:max:tx-1' the pipeline wrote before import ids gained
    // a date and an amount. The amount deliberately does NOT match the fetched row (-100 on
    // 2026-05-10): the import_id tier must find it regardless. The DATE is now load-bearing —
    // a legacy id names a counterparty for some providers, so it is only honoured within
    // MATCH_LOOKBACK_DAYS (a row a month away is next month's instance, not this one).
    const ynab: YnabTransaction = {
      id: 'y1',
      date: '2026-05-11',
      amount: -999000,
      payee_name: 'Cafe',
      memo: null,
      import_id: 'ys:max:tx-1',
      cleared: 'cleared',
      category_id: 'cat-x',
    };
    const res = await runAccountSync(
      makeInput(),
      makeDeps({ getYnabTransactions: async () => [ynab] }, state),
      onEvent
    );
    expect(res.stats).toEqual({ fetched: 1, matched: 1, neu: 0, pending: 0, skipped: 0 });
    expect(state.written).toHaveLength(1);
    expect(state.written[0]!.stats.new).toBe(0);
    expect(state.written[0]!.newTransactions).toHaveLength(0);
  });

  it('fetches YNAB history from the widest tier (the 10-day schedule merge) before the window start', async () => {
    const state = freshState();
    const { onEvent } = collect();
    let sinceSeen: string | undefined;
    await runAccountSync(
      makeInput(), // default start '2026-05-01' → expect '2026-04-21' (10 days earlier)
      makeDeps(
        {
          getYnabTransactions: async (_input, since) => {
            sinceSeen = since;
            return [];
          },
        },
        state
      ),
      onEvent
    );
    expect(sinceSeen).toBe('2026-04-21');
  });

  it('matches a bank row on the window start against a cleared YNAB row posted the day before', async () => {
    const state = freshState();
    const { onEvent } = collect();
    const res = await runAccountSync(
      makeInput(),
      makeDeps(
        {
          fetchWindow: async () => [
            makeTx({ date: '2026-05-01', amount: -100, identifier: 'w-1' }),
          ],
          // The fake ignores `sinceDate` (unlike production's `getYnabTransactions`), so this
          // passes today too — kept as a behavioural pin for the match itself, not the fetch
          // bound the test above covers.
          getYnabTransactions: async () => [
            {
              id: 'y-early',
              date: '2026-04-30', // one day before the window start
              amount: -100000,
              payee_name: 'Shop',
              memo: null,
              import_id: null,
              cleared: 'cleared',
              category_id: 'cat-1',
            },
          ],
        },
        state
      ),
      onEvent
    );
    expect(res.stats?.matched).toBe(1);
  });

  it('splits a >maxMonths range into windows and fetches each, accumulating counts', async () => {
    const state = freshState();
    const { onEvent } = collect();
    const res = await runAccountSync(
      makeInput({ startDate: '2025-01-01', endDate: '2026-01-31', maxMonths: 4 }),
      makeDeps(
        {
          // Distinct identifier PER WINDOW (derived from the window's own `start`) — a
          // cross-window dedup pass (below) must not collapse four DISTINCT
          // transactions into one just because the default fake would otherwise repeat
          // 'tx-1' across every window call. (Also re-implements the default's
          // fetchCalls bookkeeping since this override replaces it entirely.)
          fetchWindow: async (_input, start, end) => {
            state.fetchCalls.push({ start, end });
            return [makeTx({ identifier: `tx-${start}` })];
          },
        },
        state
      ),
      onEvent
    );
    expect(state.fetchCalls).toHaveLength(4);
    expect(state.fetchCalls[0]).toEqual({ start: '2025-01-01', end: '2025-04-30' });
    expect(state.fetchCalls[3]).toEqual({ start: '2026-01-01', end: '2026-01-31' });
    expect(res.stats?.fetched).toBe(4); // 1 DISTINCT tx per window × 4
    expect(state.written[0]!.fetchDateRange).toEqual({ start: '2025-01-01', end: '2026-01-31' });
  });

  // DECISIONS #104: a reconciliation keyed without a bank identifier stops reserving its YNAB
  // row once that key is missing from the fetch. "The fetch" must be every window together: if
  // one window were matched on its own, an owner fetched by ANOTHER window would read as gone.
  it('matches every window together, so a pending owner in a later window keeps its row', async () => {
    const state = freshState();
    const { onEvent } = collect();
    // Windows 2026-01-01..04-30 and 2026-05-01..05-31. The owner is in the second one.
    const owner = makeIdLessTx({ date: '2026-05-01', description: 'Office Hub Ltd' });
    const lookalike = makeTx({ date: '2026-04-30', identifier: 'w-look', description: 'Other' });
    const decisions = buildDecisionLookup({
      schemaVersion: DECISION_SCHEMA_VERSION,
      decisions: [
        {
          ynabAccountId: 'acct-1',
          providerKey: providerKey(owner),
          ynabTransactionId: 'y-reconciled',
          bankAmount: -100000,
          at: '2026-05-02T10:00:00.000Z',
        },
      ],
    });
    const res = await runAccountSync(
      makeInput({ startDate: '2026-01-01', maxMonths: 4 }),
      makeDeps(
        {
          fetchWindow: async (_input, start, end) => {
            state.fetchCalls.push({ start, end });
            return start === '2026-01-01' ? [lookalike] : [owner];
          },
          getYnabTransactions: async () => [
            {
              id: 'y-reconciled',
              date: '2026-05-01',
              amount: -100000,
              payee_name: 'Office Hub',
              memo: null,
              import_id: null,
              cleared: 'cleared',
              category_id: 'cat-1',
            },
          ],
          decisions,
        },
        state
      ),
      onEvent
    );

    expect(state.fetchCalls).toHaveLength(2);
    expect(res.stats).toEqual({ fetched: 2, matched: 1, neu: 1, pending: 0, skipped: 0 });
    expect(state.written[0]!.newTransactions.map((r) => r.provider)).toEqual([lookalike]);
  });

  // Each window is its own bank login; back-to-back logins are what trips Isracard's
  // IP-level "Block Automation". The pause goes BETWEEN windows — never before the first.
  it('calls betweenWindows once between each pair of window fetches, never before the first', async () => {
    const state = freshState();
    const { onEvent } = collect();
    const trace: string[] = [];
    await runAccountSync(
      makeInput({ startDate: '2025-01-01', endDate: '2025-12-31', maxMonths: 4 }),
      makeDeps(
        {
          fetchWindow: async (_input, start) => {
            trace.push(`fetch:${start}`);
            return [makeTx({ identifier: `tx-${start}` })];
          },
          betweenWindows: async () => {
            trace.push('pause');
          },
        },
        state
      ),
      onEvent
    );
    expect(trace).toEqual([
      'fetch:2025-01-01',
      'pause',
      'fetch:2025-05-01',
      'pause',
      'fetch:2025-09-01',
    ]);
  });

  it('a rejecting betweenWindows ends the account with account-error and fetches no further window', async () => {
    const state = freshState();
    const { events, onEvent } = collect();
    const res = await runAccountSync(
      makeInput({ startDate: '2025-01-01', endDate: '2025-12-31', maxMonths: 4 }),
      makeDeps(
        {
          betweenWindows: () => Promise.reject(new Error('Cancelled before this account finished')),
        },
        state
      ),
      onEvent
    );
    expect(state.fetchCalls).toHaveLength(1);
    expect(state.written).toHaveLength(0);
    expect(res.error?.message).toBe('Cancelled before this account finished');
    expect(events.at(-1)).toMatchObject({ type: 'account-error' });
  });

  // `providerTxs.push(...txs)` inside the per-window loop concatenates every window's
  // rows with no dedup — a boundary-day row a provider returns in two adjacent windows (or
  // any trailing-overlap response) was counted, matched and offered TWICE.
  describe('cross-window dedup', () => {
    it('dedups a row repeated across fetch windows: same identifier+date+amount counts once', async () => {
      const state = freshState();
      const lines: string[] = [];
      const res = await runAccountSync(
        // 2 windows over a 6-month range at maxMonths=4: 2026-01-01..2026-04-30 and
        // 2026-05-01..2026-06-30. The default fetchWindow fake returns the SAME row
        // (identifier 'tx-1', 2026-05-10, -100) for every window call — exactly what a
        // provider whose windowed API repeats a boundary-day row would hand back.
        makeInput({ startDate: '2026-01-01', endDate: '2026-06-30', maxMonths: 4 }),
        makeDeps({ logWindow: (l) => lines.push(l) }, state),
        collect().onEvent
      );

      expect(state.fetchCalls).toHaveLength(2); // sanity: the range really did split
      expect(res.stats).toEqual({ fetched: 1, matched: 0, neu: 1, pending: 0, skipped: 0 });
      expect(state.written[0]!.newTransactions).toHaveLength(1);
      expect(state.written[0]!.stats.totalFetched).toBe(1);

      // ONE diagnostic naming the dropped count + the account, via the SAME channel
      // logWindow already uses for the fetch-window summary — no new dep.
      expect(lines).toHaveLength(2); // [0] window summary, [1] the dedup notice
      expect(lines[1]).toContain('dropped 1');
      expect(lines[1]).toContain('acct-1');
    });

    it('never dedups an id-less row — two genuine same-day same-amount purchases both survive', async () => {
      const state = freshState();
      const res = await runAccountSync(
        makeInput({ startDate: '2026-01-01', endDate: '2026-06-30', maxMonths: 4 }),
        makeDeps(
          {
            fetchWindow: async (_input, start, end) => {
              state.fetchCalls.push({ start, end });
              return [makeIdLessTx()];
            },
          },
          state
        ),
        collect().onEvent
      );

      expect(state.fetchCalls).toHaveLength(2);
      expect(res.stats).toEqual({ fetched: 2, matched: 0, neu: 2, pending: 0, skipped: 0 });
      expect(state.written[0]!.newTransactions).toHaveLength(2);
    });
  });

  it('logs the fetch windows via the injected logWindow (provider + bounds, no secrets)', async () => {
    const state = freshState();
    const lines: string[] = [];
    await runAccountSync(
      makeInput({ provider: 'isracard', startDate: '2026-03-01', maxMonths: 3 }),
      makeDeps({ logWindow: (l) => lines.push(l) }, state),
      collect().onEvent
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('isracard');
    expect(lines[0]).toContain('2026-03-01'); // window start
    expect(lines[0]).toContain('<=3mo'); // the cap, for ≤6-month verification
    expect(lines[0]).not.toMatch(/op:\/\/|password|token/i);
  });

  it('isolates a fetch failure: emits account-error, writes nothing, resolves (never throws)', async () => {
    const state = freshState();
    const { events, onEvent } = collect();
    const deps = makeDeps(
      {
        fetchWindow: async () => {
          throw new Error('scrape failed for op://YNAB-Automation/Max/password');
        },
      },
      state
    );
    const res = await runAccountSync(makeInput(), deps, onEvent);

    expect(res.error).toBeDefined();
    expect(res.error?.type).toBe('unknown');
    expect(res.sessionId).toBeUndefined();
    expect(state.written).toHaveLength(0); // no session on failure

    const errEvent = events.find((e) => e.type === 'account-error');
    expect(errEvent).toBeDefined();
    expect(errEvent?.errorType).toBe('unknown');
    expect(events.some((e) => e.type === 'account-done')).toBe(false);
  });

  it('keeps rows of succeeded windows when one window of a multi-window sync fails, and names the missing dates', async () => {
    const state = freshState();
    const { events, onEvent } = collect();
    const deps = makeDeps(
      {
        fetchWindow: async (_input, start, end) => {
          state.fetchCalls.push({ start, end });
          if (start === '2025-05-01') {
            throw new Error('Request timed out');
          }
          return [
            providerTx({
              date: start === '2025-01-01' ? '2025-02-10' : '2025-10-10',
              amount: -50,
              description: `Coffee ${start}`,
              identifier: `id-${start}`,
            }),
          ];
        },
      },
      state
    );

    const res = await runAccountSync(
      makeInput({ startDate: '2025-01-01', endDate: '2025-12-31', maxMonths: 4 }),
      deps,
      onEvent
    );

    expect(state.fetchCalls).toEqual([
      { start: '2025-01-01', end: '2025-04-30' },
      { start: '2025-05-01', end: '2025-08-31' },
      { start: '2025-09-01', end: '2025-12-31' },
    ]);
    expect(state.written).toHaveLength(1);
    expect(itemAt(state.written, 0).newTransactions.map((r) => r.provider.date)).toEqual([
      '2025-02-10',
      '2025-10-10',
    ]);
    expect(res.sessionId).toBeDefined();
    expect(res.missingWindows).toEqual([{ start: '2025-05-01', end: '2025-08-31' }]);
    expect(res.error?.type).toBe('network');
    expect(events.some((e) => e.type === 'session' && e.sessionId === res.sessionId)).toBe(true);
    expect(events.some((e) => e.type === 'account-done')).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: 'account-error',
      errorType: 'network',
      sessionId: res.sessionId,
      fetched: 2,
      neu: 2,
      missingWindows: [{ start: '2025-05-01', end: '2025-08-31' }],
    });
  });

  it('stops remaining windows on a blocked failure after a succeeded window, and still keeps the succeeded rows', async () => {
    const state = freshState();
    const { events, onEvent } = collect();
    const deps = makeDeps(
      {
        fetchWindow: async (_input, start, end) => {
          state.fetchCalls.push({ start, end });
          if (start === '2025-05-01') {
            const err = new Error('HTTP 429');
            (err as Error & { syncErrorType?: string }).syncErrorType = 'blocked';
            throw err;
          }
          return [
            providerTx({
              date: '2025-02-10',
              amount: -50,
              description: 'Coffee',
              identifier: 'id-1',
            }),
          ];
        },
      },
      state
    );

    const res = await runAccountSync(
      makeInput({ startDate: '2025-01-01', endDate: '2025-12-31', maxMonths: 4 }),
      deps,
      onEvent
    );

    expect(state.fetchCalls).toEqual([
      { start: '2025-01-01', end: '2025-04-30' },
      { start: '2025-05-01', end: '2025-08-31' },
    ]);
    expect(state.written).toHaveLength(1);
    expect(res.missingWindows).toEqual([
      { start: '2025-05-01', end: '2025-08-31' },
      { start: '2025-09-01', end: '2025-12-31' },
    ]);
    expect(events.at(-1)).toMatchObject({
      type: 'account-error',
      errorType: 'blocked',
      missingWindows: [
        { start: '2025-05-01', end: '2025-08-31' },
        { start: '2025-09-01', end: '2025-12-31' },
      ],
    });
  });

  it('reports a non-retryable failure even when an earlier window failed with a retryable error', async () => {
    const state = freshState();
    const { events, onEvent } = collect();
    const deps = makeDeps(
      {
        fetchWindow: async (_input, start, end) => {
          state.fetchCalls.push({ start, end });
          if (start === '2025-05-01') {
            throw new Error('Request timed out');
          }
          if (start === '2025-09-01') {
            const err = new Error('HTTP 429');
            (err as Error & { syncErrorType?: string }).syncErrorType = 'blocked';
            throw err;
          }
          return [
            providerTx({
              date: '2025-02-10',
              amount: -50,
              description: 'Coffee',
              identifier: 'id-1',
            }),
          ];
        },
      },
      state
    );

    const res = await runAccountSync(
      makeInput({ startDate: '2025-01-01', endDate: '2025-12-31', maxMonths: 4 }),
      deps,
      onEvent
    );

    expect(res.error?.type).toBe('blocked');
    expect(events.at(-1)).toMatchObject({
      type: 'account-error',
      errorType: 'blocked',
      missingWindows: [
        { start: '2025-05-01', end: '2025-08-31' },
        { start: '2025-09-01', end: '2025-12-31' },
      ],
    });
  });

  it('fetches only input.windows when retrying missing dates', async () => {
    const state = freshState();
    const deps = makeDeps(
      {
        ...emptyPrior([{ start: '2025-05-01', end: '2025-08-31' }]),
        fetchWindow: async (_input, start, end) => {
          state.fetchCalls.push({ start, end });
          return [
            providerTx({
              date: '2025-06-10',
              amount: -30,
              description: 'Retry row',
              identifier: 'id-r',
            }),
          ];
        },
      },
      state
    );

    const res = await runAccountSync(
      makeInput({
        startDate: '2025-05-01',
        endDate: '2025-08-31',
        maxMonths: 4,
        windows: [{ start: '2025-05-01', end: '2025-08-31' }],
        priorSessionId: 'prior',
      }),
      deps,
      collect().onEvent
    );

    expect(state.fetchCalls).toEqual([{ start: '2025-05-01', end: '2025-08-31' }]);
    expect(res.error).toBeUndefined();
    expect(res.missingWindows).toBeUndefined();
    expect(res.stats?.neu).toBe(1);
  });

  it('does not release a fallback-keyed ledger row from the missing window to match a row in a fetched window', async () => {
    const state = freshState();
    const settledInMissingWindow = makeIdLessTx({
      date: '2025-08-31',
      amount: -100,
      description: 'Pending Card Charge',
    });
    expect(isFallbackKey(providerKey(settledInMissingWindow))).toBe(true);
    const decisions = buildDecisionLookup({
      schemaVersion: DECISION_SCHEMA_VERSION,
      decisions: [
        {
          ynabAccountId: 'acct-1',
          providerKey: providerKey(settledInMissingWindow),
          ynabTransactionId: 'ynab-settled',
          bankAmount: -100_000,
          at: '2025-09-01T00:00:00.000Z',
        },
      ],
      ignored: [],
    });

    const deps = makeDeps(
      {
        decisions,
        fetchWindow: async (_input, start, end) => {
          state.fetchCalls.push({ start, end });
          if (start === '2025-05-01') {
            throw new Error('Request timed out');
          }
          if (start === '2025-09-01') {
            // Same amount and within ±1 day of 2025-08-31, in a fetched window:
            // must NOT claim ynab-settled because 2025-08-31 was in the missing window.
            return [
              providerTx({
                date: '2025-09-01',
                amount: -100,
                description: 'Different Merchant',
                identifier: 'id-sep-1',
              }),
            ];
          }
          return [];
        },
        getYnabTransactions: async () => [
          {
            id: 'ynab-settled',
            account_id: 'acct-1',
            date: '2025-08-31',
            amount: -100_000,
            payee_id: null,
            payee_name: 'Pending Card Charge',
            category_id: null,
            category_name: null,
            memo: null,
            cleared: 'cleared',
            approved: false,
            import_id: null,
            deleted: false,
          },
        ],
      },
      state
    );

    const res = await runAccountSync(
      makeInput({ startDate: '2025-01-01', endDate: '2025-12-31', maxMonths: 4 }),
      deps,
      collect().onEvent
    );

    expect(res.stats?.matched).toBe(0);
    expect(res.stats?.neu).toBe(1);
    expect(itemAt(state.written, 0).newTransactions.map((r) => r.provider.date)).toEqual([
      '2025-09-01',
    ]);
  });

  it('does not re-split a month-end-clamped missing window on retry (one sign-in, not two)', async () => {
    const state = freshState();
    const deps = makeDeps(
      {
        ...emptyPrior([{ start: '2026-02-28', end: '2026-05-29' }], [], 'isracard'),
        fetchWindow: async (_input, start, end) => {
          state.fetchCalls.push({ start, end });
          return [
            providerTx({
              date: '2026-04-01',
              amount: -50,
              description: 'Month-end retry row',
              identifier: 'id-me-1',
            }),
          ];
        },
      },
      state
    );

    // For startDate 2025-11-30 with maxMonths 3, window 2 is 2026-02-28..2026-05-29
    // (91 days; re-splitting from 2026-02-28 would split into 02-28..05-27 and 05-28..05-29).
    const res = await runAccountSync(
      makeInput({
        provider: 'isracard',
        startDate: '2025-11-30',
        endDate: '2026-05-29',
        maxMonths: 3,
        windows: [{ start: '2026-02-28', end: '2026-05-29' }],
        priorSessionId: 'prior',
      }),
      deps,
      collect().onEvent
    );

    expect(state.fetchCalls).toEqual([{ start: '2026-02-28', end: '2026-05-29' }]);
    expect(res.error).toBeUndefined();
    expect(res.stats?.neu).toBe(1);
  });

  it.each([
    ['does not release', 'outside every fetched window', [], 1],
    [
      'releases',
      'inside a window the partial sync fetched',
      [{ start: '2025-06-02', end: '2025-10-01' }],
      0,
    ],
  ])(
    'on a retry %s a fallback-keyed ledger owner dated %s',
    async (_does, _where, fetched, neu) => {
      const state = freshState();
      const settledOutsideRetry = makeIdLessTx({
        date: '2025-10-01',
        amount: -100,
        description: 'Earlier Window Charge',
      });
      expect(isFallbackKey(providerKey(settledOutsideRetry))).toBe(true);
      const decisions = buildDecisionLookup({
        schemaVersion: DECISION_SCHEMA_VERSION,
        decisions: [
          {
            ynabAccountId: 'acct-1',
            providerKey: providerKey(settledOutsideRetry),
            ynabTransactionId: 'ynab-settled',
            bankAmount: -100_000,
            at: '2025-10-02T00:00:00.000Z',
          },
        ],
        ignored: [],
      });

      const deps = makeDeps(
        {
          ...emptyPrior([{ start: '2025-10-02', end: '2026-02-01' }], fetched),
          decisions,
          fetchWindow: async (_input, start, end) => {
            state.fetchCalls.push({ start, end });
            return [
              providerTx({
                date: '2025-10-02',
                amount: -100,
                description: 'Different Merchant In Retry',
                identifier: 'id-oct-2',
              }),
            ];
          },
          getYnabTransactions: async () => [
            {
              id: 'ynab-settled',
              account_id: 'acct-1',
              date: '2025-10-01',
              amount: -100_000,
              payee_id: null,
              payee_name: 'Earlier Window Charge',
              category_id: null,
              category_name: null,
              memo: null,
              cleared: 'cleared',
              approved: false,
              import_id: null,
              deleted: false,
            },
          ],
        },
        state
      );

      const res = await runAccountSync(
        makeInput({
          startDate: '2025-10-02',
          endDate: '2026-02-01',
          maxMonths: 4,
          windows: [{ start: '2025-10-02', end: '2026-02-01' }],
          priorSessionId: 'prior',
        }),
        deps,
        collect().onEvent
      );

      expect(res.stats?.neu).toBe(neu);
      expect(res.stats?.matched).toBe(1 - neu);
      expect(itemAt(state.written, 0).newTransactions.map((r) => r.provider.date)).toEqual(
        neu ? ['2025-10-02'] : []
      );
    }
  );

  it('records the budget on a partly synced session, and what a later retry needs', async () => {
    const state = freshState();
    const deps = makeDeps(
      {
        budgetId: 'budget-123',
        fetchWindow: async (_input, start) => {
          if (start === '2025-05-01') throw new Error('Request timed out');
          return [makeTx({ date: '2025-02-10' })];
        },
      },
      state
    );

    await runAccountSync(
      makeInput({ startDate: '2025-01-01', endDate: '2025-12-31', maxMonths: 4 }),
      deps,
      collect().onEvent
    );

    expect(itemAt(state.written, 0).partialSync).toBeDefined();
    expect(itemAt(state.written, 0).budgetId).toBe('budget-123');
  });

  it('a retry that is partly synced itself keeps the rows of the first sync for the next', async () => {
    const state = freshState();
    const windows = [
      { start: '2025-06-01', end: '2025-09-30' },
      { start: '2025-10-01', end: '2026-01-31' },
    ];
    const first = [makeTx({ date: '2026-02-10', identifier: 'first' })];
    await runAccountSync(
      makeInput({
        startDate: '2025-06-01',
        endDate: '2026-01-31',
        windows,
        priorSessionId: 'prior',
      }),
      makeDeps(
        {
          loadPriorSession: async () => ({
            status: 'ok',
            session: sessionOf({
              id: 'prior',
              provider: 'max',
              partialSync: {
                succeededWindows: [{ start: '2026-02-01', end: '2026-05-31' }],
                missingWindows: windows,
                fetchedRows: [{ window: { start: '2026-02-01', end: '2026-05-31' }, rows: first }],
              },
            }),
          }),
          fetchWindow: async (_input, start) => {
            if (start === '2025-10-01') throw new Error('Request timed out');
            return [makeTx({ date: '2025-06-10', identifier: 'second' })];
          },
        },
        state
      ),
      collect().onEvent
    );

    const { partialSync } = itemAt(state.written, 0);
    expect(partialSync?.missingWindows).toEqual([windows[1]]);
    expect(partialSync?.fetchedRows?.flatMap((g) => g.rows.map((r) => r.identifier))).toEqual([
      'second',
      'first',
    ]);
  });

  it('emits missingWindows when a windows-limited retry fails completely', async () => {
    const state = freshState();
    const { events, onEvent } = collect();
    const deps = makeDeps(
      {
        ...emptyPrior([{ start: '2025-10-02', end: '2026-02-01' }]),
        fetchWindow: async () => {
          throw new Error('Request timed out');
        },
      },
      state
    );

    const res = await runAccountSync(
      makeInput({
        startDate: '2025-10-02',
        endDate: '2026-02-01',
        maxMonths: 4,
        windows: [{ start: '2025-10-02', end: '2026-02-01' }],
        priorSessionId: 'prior',
      }),
      deps,
      onEvent
    );

    expect(res.missingWindows).toEqual([{ start: '2025-10-02', end: '2026-02-01' }]);
    const errEvent = events.find((e) => e.type === 'account-error');
    expect(errEvent).toMatchObject({
      type: 'account-error',
      missingWindows: [{ start: '2025-10-02', end: '2026-02-01' }],
    });
  });

  const MISSING = { start: '2025-10-02', end: '2026-02-01' };
  const retryInput = () =>
    makeInput({
      startDate: MISSING.start,
      endDate: MISSING.end,
      windows: [MISSING],
      priorSessionId: 'prior',
    });
  const priorWith = (memo: string | null): SyncSession =>
    sessionOf({
      id: 'prior',
      provider: 'max',
      stats: { totalFetched: 4, matched: 3, pendingMatches: 0, new: 1, skipped: 0 },
      newTransactions: [candidateRow({ rowId: 'new-1', provider: makeTx(), memo })],
      partialSync: {
        succeededWindows: [{ start: '2026-02-02', end: '2026-05-31' }],
        missingWindows: [MISSING],
        fetchedRows: [{ window: { start: '2026-02-02', end: '2026-05-31' }, rows: [makeTx()] }],
      },
    });

  it('carries an edit saved while the retry was reading YNAB', async () => {
    const state = freshState();
    let onDisk = priorWith(null);
    const deps = makeDeps(
      {
        loadPriorSession: async () => ({ status: 'ok', session: structuredClone(onDisk) }),
        fetchWindow: async () => [makeTx({ identifier: 'tx-2', date: '2025-12-01' })],
        getYnabTransactions: async () => {
          onDisk = priorWith('typed meanwhile');
          return [];
        },
      },
      state
    );

    await runAccountSync(retryInput(), deps, collect().onEvent);

    expect(itemAt(state.written, 0).newTransactions.map((r) => r.memo)).toContain(
      'typed meanwhile'
    );
    expect(itemAt(state.written, 0).retryOf).toBe('prior');
  });

  it.each([
    ['fetch', { fetchWindow: async () => Promise.reject(new Error('Request timed out')) }],
    ['YNAB read', { getYnabTransactions: async () => Promise.reject(new Error('timed out')) }],
  ])(
    'a retry whose %s fails still names its session, its dates and its counts',
    async (_what, failing: Partial<AccountSyncDeps>) => {
      const { events, onEvent } = collect();
      const deps = makeDeps(
        { loadPriorSession: async () => ({ status: 'ok', session: priorWith(null) }), ...failing },
        freshState()
      );

      await runAccountSync(retryInput(), deps, onEvent);

      expect(events.find((e) => e.type === 'account-error')).toMatchObject({
        sessionId: 'prior',
        missingWindows: [MISSING],
        fetched: 4,
        matched: 3,
        neu: 1,
        pending: 0,
      });
    }
  );

  it.each(['before the sign-in', 'while the retry ran'])(
    'refuses a retry whose session was superseded %s as stale, naming nothing to retry',
    async (when) => {
      const state = freshState();
      const { events, onEvent } = collect();
      let loads = 0;
      const deps = makeDeps(
        {
          loadPriorSession: async () =>
            when === 'before the sign-in' || ++loads > 1
              ? { status: 'superseded', reason: 'A newer sync session superseded it.' }
              : { status: 'ok', session: priorWith(null) },
        },
        state
      );

      await runAccountSync(retryInput(), deps, onEvent);

      expect(state.written).toEqual([]);
      const error = events.find((e) => e.type === 'account-error');
      expect(error?.errorType).toBe('stale');
      expect(error?.message).toContain('superseded');
      expect(error).not.toHaveProperty('missingWindows');
      expect(error).not.toHaveProperty('sessionId');
    }
  );

  it.each([
    ['another card', { providerAccountNumber: '7103' }],
    ['another login', { itemName: 'Max-Other' }],
    ['another bank', { provider: 'visaCal' }],
  ])('refuses a retry once the account is mapped to %s', async (_what, mapped) => {
    const state = freshState();
    const mapping = { provider: 'max', itemName: 'Max-Login', providerAccountNumber: '7102' };
    const from = { startDate: '2026-01-01', maxMonths: 3, ...mapping };
    await runAccountSync(
      makeInput(from),
      makeDeps(
        {
          fetchWindow: async (_input, start) => {
            if (start !== '2026-01-01') throw new Error('Request timed out');
            return [makeTx({ date: '2026-01-10' })];
          },
        },
        state
      ),
      collect().onEvent
    );
    const prior = itemAt(state.written, 0);
    const windows = prior.partialSync?.missingWindows ?? [];
    expect(windows).toHaveLength(1);

    const retry = async (now: Partial<AccountSyncInput>): Promise<SyncEvent | undefined> => {
      const { events, onEvent } = collect();
      const deps = makeDeps(
        { loadPriorSession: async () => ({ status: 'ok', session: structuredClone(prior) }) },
        state
      );
      const input = makeInput({ ...from, windows, priorSessionId: prior.id, ...now });
      await runAccountSync(input, deps, onEvent);
      return events.at(-1);
    };

    expect(await retry(mapped)).toMatchObject({ type: 'account-error', errorType: 'stale' });
    expect(state.fetchCalls).toEqual([]);
    expect(state.written).toHaveLength(1);
    expect(await retry({})).toMatchObject({ type: 'account-done' });
  });

  it('merges a prior waiting session into the new session on a windows-limited retry', async () => {
    const state = freshState();
    const { events, onEvent } = collect();
    // First run: windows 1 & 3 succeed, window 2 fails -> writes partial session.
    const partialSession = makeDeps(
      {
        fetchWindow: async (_input, start) => {
          if (start === '2025-05-01') throw new Error('Request timed out');
          return [
            providerTx({
              date: start === '2025-01-01' ? '2025-02-10' : '2025-10-10',
              amount: -40,
              description: start === '2025-01-01' ? 'W1 row' : 'W3 row',
              identifier: start === '2025-01-01' ? 'id-w1' : 'id-w3',
            }),
          ];
        },
      },
      state
    );
    await runAccountSync(
      makeInput({ startDate: '2025-01-01', endDate: '2025-12-31', maxMonths: 4 }),
      partialSession,
      collect().onEvent
    );
    const prior = itemAt(state.written, 0);
    expect(prior.newTransactions.map((r) => r.provider.description)).toEqual(['W1 row', 'W3 row']);

    // Second run: retry window 2 against the named partial session.
    const retryDeps = makeDeps(
      {
        loadPriorSession: async () => ({ status: 'ok', session: prior }),
        fetchWindow: async () => [
          providerTx({
            date: '2025-06-15',
            amount: -25,
            description: 'W2 row',
            identifier: 'id-w2',
          }),
        ],
      },
      state
    );
    const retryRes = await runAccountSync(
      makeInput({
        startDate: '2025-05-01',
        endDate: '2025-08-31',
        maxMonths: 4,
        windows: [{ start: '2025-05-01', end: '2025-08-31' }],
        priorSessionId: prior.id,
      }),
      retryDeps,
      onEvent
    );

    const merged = itemAt(state.written, 1);
    // In window order, the order the first pass matched them in.
    expect(merged.newTransactions.map((r) => r.provider.description)).toEqual([
      'W1 row',
      'W2 row',
      'W3 row',
    ]);
    const rowIds = [
      ...merged.newTransactions.map((r) => r.rowId),
      ...merged.pendingUpdates.map((r) => r.rowId),
      ...(merged.ignoredRows ?? []).map((r) => r.row.rowId),
    ];
    expect(new Set(rowIds).size).toBe(rowIds.length);
    expect(merged.fetchDateRange).toEqual({ start: '2025-01-01', end: '2025-12-31' });
    expect(retryRes.stats?.neu).toBe(3);
    const doneEvent = events.find((e) => e.type === 'account-done');
    expect(doneEvent).toMatchObject({ type: 'account-done', neu: 3, fetched: 3 });
  });

  it.each(['forward', 'reverse'] as const)(
    'matches combined bank rows across partial and retry windows in one pass (%s order) without dropping a boundary charge, and preserves review edits',
    async (order) => {
      const state = freshState();
      const pendingYnab: YnabTransaction = {
        id: 'ynab-pending-boundary',
        date: '2025-09-30',
        amount: -75_000,
        payee_name: 'Boundary Merchant',
        category_id: null,
        category_name: null,
        memo: null,
        cleared: 'uncleared',
        import_id: null,
      };
      const chargeA = providerTx({
        date: '2025-09-30',
        amount: -75,
        description: 'Charge Sep 30',
        identifier: 'id-sep-30',
      });
      const chargeB = providerTx({
        date: '2025-10-01',
        amount: -75,
        description: 'Charge Oct 1',
        identifier: 'id-oct-1',
      });
      const w1 = { start: '2025-09-01', end: '2025-09-30' };
      const w2 = { start: '2025-10-01', end: '2025-10-31' };
      const firstSuccess = order === 'forward' ? chargeA : chargeB;
      const retrySuccess = order === 'forward' ? chargeB : chargeA;
      const failStart = order === 'forward' ? w2.start : w1.start;
      const retryWindow = order === 'forward' ? w2 : w1;

      await runAccountSync(
        makeInput({ startDate: '2025-09-01', endDate: '2025-10-31', maxMonths: 1 }),
        makeDeps(
          {
            fetchWindow: async (_input, start) => {
              if (start === failStart) throw new Error('Request timed out');
              return [firstSuccess];
            },
            getYnabTransactions: async () => [pendingYnab],
          },
          state
        ),
        collect().onEvent
      );

      const prior = itemAt(state.written, 0);
      expect(prior.pendingUpdates).toHaveLength(1);
      // Simulate user review edit on the prior pending update before clicking Retry.
      itemAt(prior.pendingUpdates, 0).memo = 'User reviewed memo';
      itemAt(prior.pendingUpdates, 0).reviewStatus = 'approved';

      const retryRes = await runAccountSync(
        makeInput({
          startDate: retryWindow.start,
          endDate: retryWindow.end,
          maxMonths: 1,
          windows: [retryWindow],
          priorSessionId: prior.id,
        }),
        makeDeps(
          {
            loadPriorSession: async () => ({ status: 'ok', session: prior }),
            fetchWindow: async () => [retrySuccess],
            getYnabTransactions: async () => [pendingYnab],
          },
          state
        ),
        collect().onEvent
      );

      expect(retryRes.error).toBeUndefined();
      const merged = itemAt(state.written, 1);
      expect(merged.pendingUpdates).toHaveLength(1);
      expect(merged.newTransactions).toHaveLength(1);
      if (order === 'forward') {
        expect(itemAt(merged.pendingUpdates, 0).memo).toBe('User reviewed memo');
        expect(itemAt(merged.pendingUpdates, 0).reviewStatus).toBe('approved');
      } else {
        // The full lookback pairs the pending row with the exact-date charge, a different bank
        // row than the first pass had: the edit was made on another row, so it is not carried.
        expect(itemAt(merged.pendingUpdates, 0).provider.identifier).toBe('id-sep-30');
        expect(itemAt(merged.pendingUpdates, 0).memo).toBeNull();
        expect(itemAt(merged.pendingUpdates, 0).reviewStatus).toBe('pending');
      }
      const allIds = [
        ...merged.newTransactions.map((r) => r.rowId),
        ...merged.pendingUpdates.map((r) => r.rowId),
      ];
      expect(new Set(allIds).size).toBe(2);
    }
  );

  it('fails explicitly without merging when priorSessionId was superseded by an intervening sync', async () => {
    const state = freshState();
    const { events, onEvent } = collect();
    const deps = makeDeps(
      {
        loadPriorSession: async () => ({
          status: 'superseded',
          reason: 'A newer sync session superseded the partial sync.',
        }),
        fetchWindow: async () => {
          throw new Error('should not fetch when already superseded');
        },
      },
      state
    );

    const res = await runAccountSync(
      makeInput({
        startDate: '2025-05-01',
        endDate: '2025-08-31',
        maxMonths: 4,
        windows: [{ start: '2025-05-01', end: '2025-08-31' }],
        priorSessionId: '2025-05-01T00-00-00_max_acct-1',
      }),
      deps,
      onEvent
    );

    expect(res.error?.message).toContain('superseded');
    expect(state.written).toHaveLength(0);
    expect(state.fetchCalls).toHaveLength(0);
    expect(events.some((e) => e.type === 'account-error')).toBe(true);
  });

  it('preserves a non-retryable blocked classification when post-fetch YNAB read fails', async () => {
    const state = freshState();
    const { events, onEvent } = collect();
    const deps = makeDeps(
      {
        fetchWindow: async (_input, start, end) => {
          state.fetchCalls.push({ start, end });
          if (start === '2025-05-01') {
            throw Object.assign(new Error('429 Block Automation'), { syncErrorType: 'blocked' });
          }
          return [makeTx({ date: '2025-02-10', identifier: 'w1-ok' })];
        },
        getYnabTransactions: async () => {
          throw new Error('YNAB API request timed out after 30000ms');
        },
      },
      state
    );

    const res = await runAccountSync(
      makeInput({ startDate: '2025-01-01', endDate: '2025-12-31', maxMonths: 4 }),
      deps,
      onEvent
    );

    expect(res.error?.type).toBe('blocked');
    expect(res.error?.message).toContain('YNAB API request timed out');
    const errEvent = events.find((e) => e.type === 'account-error');
    expect(errEvent?.errorType).toBe('blocked');
    expect(state.written).toHaveLength(0);
  });

  it('sorts reversed retry windows so YNAB history covers the earliest window', async () => {
    const state = freshState();
    let seenSinceDate: string | undefined;
    const marchYnab: YnabTransaction = {
      id: 'ynab-march',
      date: '2025-03-10',
      amount: -50_000,
      payee_name: 'March Store',
      category_id: null,
      category_name: null,
      memo: null,
      cleared: 'cleared',
      import_id: null,
    };

    const res = await runAccountSync(
      makeInput({
        startDate: '2025-03-01',
        endDate: '2025-11-30',
        maxMonths: 4,
        windows: [
          { start: '2025-11-01', end: '2025-11-30' },
          { start: '2025-03-01', end: '2025-03-31' },
        ],
        priorSessionId: 'prior',
      }),
      makeDeps(
        {
          ...emptyPrior([
            { start: '2025-11-01', end: '2025-11-30' },
            { start: '2025-03-01', end: '2025-03-31' },
          ]),
          fetchWindow: async (_input, start, end) => {
            state.fetchCalls.push({ start, end });
            if (start === '2025-03-01') {
              return [
                providerTx({
                  date: '2025-03-10',
                  amount: -50,
                  description: 'March Store',
                  identifier: 'id-mar',
                }),
              ];
            }
            return [];
          },
          getYnabTransactions: async (_input, sinceDate) => {
            seenSinceDate = sinceDate;
            return [marchYnab];
          },
        },
        state
      ),
      collect().onEvent
    );

    expect(seenSinceDate).toBe('2025-02-19');
    expect(itemAt(state.written, 0).fetchDateRange).toEqual({
      start: '2025-03-01',
      end: '2025-11-30',
    });
    expect(res.stats?.matched).toBe(1);
    expect(res.stats?.neu).toBe(0);
  });

  // The module header claims failure isolation covers the WHOLE routine, but until this
  // task only the fetch loop was wrapped — everything after it (YNAB history, classification,
  // session listing/writing) could throw and kill the whole worker. One case per unguarded
  // dependency call.
  it.each<[string, (d: AccountSyncDeps) => void]>([
    [
      'getYnabTransactions',
      (d) => {
        // Deliberately NOT a real-looking YNAB error string: M7's message-based
        // classifyError fallback (below) now recognizes '429' as 'blocked', so a
        // filler message containing it would collide with that feature instead of
        // testing what this case is actually about — that the dependency call is
        // wrapped by failure isolation at all.
        d.getYnabTransactions = async () => {
          throw new Error('boom');
        };
      },
    ],
    [
      'writeSession',
      (d) => {
        d.writeSession = async () => {
          throw new Error('ENOSPC');
        };
      },
    ],
    [
      'classifyRows',
      (d) => {
        d.classifyRows = () => {
          throw new Error('bad rule');
        };
      },
    ],
  ])(
    'isolates a failure in %s: emits account-error, writes nothing, resolves (never throws)',
    async (_name, breakDep) => {
      const state = freshState();
      const { events, onEvent } = collect();
      const deps = makeDeps({}, state);
      breakDep(deps);

      const res = await runAccountSync(makeInput(), deps, onEvent);

      expect(res.error).toBeDefined();
      expect(res.error?.type).toBe('unknown');
      expect(res.sessionId).toBeUndefined();
      expect(state.written).toHaveLength(0); // no session on failure, incl. writeSession itself

      // A failure after account-done cannot exist: exactly one account-error, and it's last.
      expect(events.filter((e) => e.type === 'account-error')).toHaveLength(1);
      expect(events.at(-1)?.type).toBe('account-error');
      expect(events.at(-1)).toMatchObject({ type: 'account-error', errorType: 'unknown' });
      expect(events.some((e) => e.type === 'account-done')).toBe(false);
    }
  );

  // `classifyError` only read an attached `err.syncErrorType`, so a plain
  // `Error` thrown by a dependency this pipeline doesn't itself classify — chiefly the
  // YNAB client (`src/ynab/ynab-client.ts`), whose timeouts and 429s are
  // ordinary `Error`s with no `syncErrorType` — always landed as 'unknown'.
  describe('classifyError message fallback (no syncErrorType attached)', () => {
    it.each<[string, SyncErrorType, string]>([
      [
        'a YNAB client timeout (AbortSignal.timeout)',
        'network',
        'YNAB API request timed out after 30000ms',
      ],
      ['a YNAB client 429', 'blocked', 'YNAB API error (429): rate limited'],
      ['a message matching neither pattern (existing behaviour, kept)', 'unknown', 'EIO'],
    ])('classifies %s as %s', async (_label, expectedType, message) => {
      const state = freshState();
      const { events, onEvent } = collect();
      const res = await runAccountSync(
        makeInput(),
        makeDeps(
          {
            getYnabTransactions: async () => {
              throw new Error(message);
            },
          },
          state
        ),
        onEvent
      );

      expect(res.error?.type).toBe(expectedType);
      expect(events.at(-1)).toMatchObject({ type: 'account-error', errorType: expectedType });
    });
  });

  // A config error is named by the producer (pickAccount, an unsupported provider) and must
  // survive any wording: a path, an account name or a masked number in its message can look
  // like a timeout, a 429 or a password problem to the message fallback (DECISIONS #122).
  it.each([
    'providerAccountNumber "…0429" matches none of the accounts this login returned (…7101). Edit config/accounts.json: set it to the last digits of one of them.',
    'provider-rules: transfer target account(s) not found among open YNAB accounts: max transferRules → "Network Savings (timed out)". Fix the name in config/provider-rules.json',
    'The app cannot sync provider "password429" yet. Edit /Users/x/network/config/accounts.json: remove this account.',
  ])('keeps an attached config classification whatever the message says: %s', async (message) => {
    const state = freshState();
    const { events, onEvent } = collect();
    const err = Object.assign(new Error(message), { syncErrorType: 'config' });
    const res = await runAccountSync(
      makeInput(),
      makeDeps({ fetchWindow: async () => Promise.reject(err) }, state),
      onEvent
    );

    expect(res.error).toEqual({ type: 'config', message });
    expect(events.at(-1)).toMatchObject({ type: 'account-error', errorType: 'config', message });
  });

  it('passes a typed error classification through (e.g. requires2FA)', async () => {
    const state = freshState();
    const { events, onEvent } = collect();
    const err = Object.assign(new Error('register this device first'), {
      syncErrorType: 'requires2FA',
    });
    const res = await runAccountSync(
      makeInput({ provider: 'hapoalim', ynabAccountName: 'Checking - Poalim' }),
      makeDeps({ fetchWindow: async () => Promise.reject(err) }, state),
      onEvent
    );
    expect(res.error?.type).toBe('requires2FA');
    expect(events.find((e) => e.type === 'account-error')?.errorType).toBe('requires2FA');
  });

  it('does nothing to fetch when the range is empty (start in the future)', async () => {
    const state = freshState();
    const { events, onEvent } = collect();
    const res = await runAccountSync(
      makeInput({ startDate: '2027-01-01' }),
      makeDeps({}, state),
      onEvent
    );
    expect(state.fetchCalls).toHaveLength(0);
    expect(state.written).toHaveLength(0);
    expect(res.sessionId).toBeUndefined();
    expect(res.stats).toEqual({ fetched: 0, matched: 0, neu: 0, pending: 0, skipped: 0 });
    expect(events[events.length - 1]?.type).toBe('account-done');
  });

  // ── Reconciled rows (sync-decisions ledger) ────────────────────────────────
  describe('previously reconciled transactions', () => {
    const reconciled = (over: Partial<SyncDecision> = {}): SyncDecision => ({
      ynabAccountId: 'acct-1',
      providerKey: providerKey(makeTx()),
      ynabTransactionId: 'ynab-pending',
      at: '2026-05-20T10:00:00.000Z',
      ...over,
    });

    const pendingYnab: YnabTransaction = {
      id: 'ynab-pending',
      date: '2026-05-10',
      amount: -100000,
      payee_name: 'Cafe',
      memo: null,
      import_id: null,
      cleared: 'uncleared',
    };

    it('passes the lookup through to the matcher (reconciled pending row → matched)', async () => {
      const state = freshState();
      const settled = buildDecisionLookup({
        schemaVersion: DECISION_SCHEMA_VERSION,
        decisions: [reconciled()],
      });

      const res = await runAccountSync(
        makeInput(),
        makeDeps({ getYnabTransactions: async () => [pendingYnab], decisions: settled }, state),
        collect().onEvent
      );

      expect(res.stats).toEqual({ fetched: 1, matched: 1, neu: 0, pending: 0, skipped: 0 });
      expect(state.written[0]!.pendingUpdates).toHaveLength(0);
    });

    it('holds a row the user IGNORED (skipped in a finished review) out of review and its counts', async () => {
      const state = freshState();
      const { events, onEvent } = collect();
      const decisions = buildDecisionLookup({
        schemaVersion: DECISION_SCHEMA_VERSION,
        decisions: [],
        ignored: [
          {
            ynabAccountId: 'acct-1',
            providerKey: providerKey(makeTx()),
            bankAmount: -100000,
            at: '2026-05-20T10:00:00.000Z',
          },
        ],
      });

      const res = await runAccountSync(makeInput(), makeDeps({ decisions }, state), onEvent);

      expect(res.stats).toEqual({ fetched: 1, matched: 0, neu: 0, pending: 0, skipped: 0 });
      // The /sync screen's "Review N" reads these — an ignored row is not review work.
      expect(events.find((e) => e.type === 'account-done')).toMatchObject({ neu: 0 });
      expect(state.written[0]!.newTransactions).toHaveLength(0);
      expect(state.written[0]!.ignoredRows).toHaveLength(1);
    });

    it('re-offers a row with nothing recorded for it (skipped in a review never finished)', async () => {
      const state = freshState();

      const res = await runAccountSync(
        makeInput(),
        makeDeps(
          { getYnabTransactions: async () => [pendingYnab], decisions: EMPTY_DECISION_LOOKUP },
          state
        ),
        collect().onEvent
      );

      expect(res.stats).toEqual({ fetched: 1, matched: 0, neu: 0, pending: 1, skipped: 0 });
      expect(state.written[0]!.pendingUpdates).toHaveLength(1);
    });

    it('leaves everything alone with an empty ledger (default behavior)', async () => {
      const state = freshState();
      await runAccountSync(makeInput(), makeDeps({}, state), collect().onEvent);
      expect(state.written[0]!.newTransactions).toHaveLength(1);
      expect(state.written[0]!.skippedTransactions).toHaveLength(0);
    });
  });
});

// --- provider-rules wiring (standalone PR2): classifyRows + skip partitioning ---

describe('runAccountSync — provider-rules classification (classifyRows)', () => {
  it('partitions rule-skipped NEW rows into skippedTransactions with the directive reason', async () => {
    const state = freshState();
    const { events, onEvent } = collect();
    const rows = [
      makeTx({ identifier: 'tx-1', description: 'דמי מנוי ONE PLUS', amount: -40 }),
      makeTx({ identifier: 'tx-2', description: 'Cafe' }),
    ];
    const res = await runAccountSync(
      makeInput(),
      makeDeps(
        {
          fetchWindow: async () => rows,
          classifyRows: (_provider, classified) =>
            classified.map((r): ResolvedRowDirective =>
              r.description.includes('ONE PLUS')
                ? { kind: 'skip', reason: 'ONE PLUS fee (nets to zero)' }
                : { kind: 'regular' }
            ),
        },
        state
      ),
      onEvent
    );

    // stats + events reflect rows AFTER the skip partition
    expect(res.stats).toEqual({ fetched: 2, matched: 0, neu: 1, pending: 0, skipped: 1 });
    const done = events[events.length - 1]!;
    expect(done).toMatchObject({ type: 'account-done', fetched: 2, neu: 1 });
    const matchCounts = events.find((e) => e.type === 'counts' && e.matched !== undefined);
    expect(matchCounts).toMatchObject({ neu: 1 });

    const session = state.written[0]!;
    expect(session.newTransactions).toHaveLength(1);
    expect(session.newTransactions[0]!.provider.description).toBe('Cafe');
    expect(session.skippedTransactions).toEqual([
      { transaction: rows[0], reason: 'ONE PLUS fee (nets to zero)' },
    ]);
    // session stats stay consistent: matched + pending + new + skipped === totalFetched
    expect(session.stats).toEqual({
      totalFetched: 2,
      matched: 0,
      pendingMatches: 0,
      new: 1,
      skipped: 1,
    });
  });

  it('skips future-dated NEW rows UNCONDITIONALLY (all providers, even without classifyRows)', async () => {
    const state = freshState();
    const { onEvent } = collect();
    // NOW = 2026-05-31; the provider returns a row dated after today.
    const future = makeTx({ identifier: 'tx-f', date: '2026-06-15', description: 'Future charge' });
    const res = await runAccountSync(
      makeInput(),
      makeDeps({ fetchWindow: async () => [makeTx(), future] }, state),
      onEvent
    );

    expect(res.stats).toEqual({ fetched: 2, matched: 0, neu: 1, pending: 0, skipped: 1 });
    const session = state.written[0]!;
    expect(session.newTransactions).toHaveLength(1);
    expect(session.skippedTransactions).toHaveLength(1);
    expect(session.skippedTransactions[0]!.transaction).toEqual(future);
    expect(session.skippedTransactions[0]!.reason).toContain('Future-dated');
    expect(session.skippedTransactions[0]!.reason).toContain('2026-06-15');
    expect(session.skippedTransactions[0]!.reason).toContain('2026-05-31'); // deterministic clock
  });

  it('forwards directives into the written session (a transfer directive PRE-MARKS the row, unapproved)', async () => {
    const state = freshState();
    const { onEvent } = collect();
    await runAccountSync(
      makeInput(),
      makeDeps(
        {
          fetchWindow: async () => [makeTx({ description: 'העברה למקס איט' })],
          classifyRows: (_provider, classified) =>
            classified.map((): ResolvedRowDirective => ({
              kind: 'transfer',
              transferPayeeId: 'tp-max',
              transferAccountId: 'acct-max',
              transferAccountName: 'Max - 7101',
            })),
        },
        state
      ),
      onEvent
    );

    const row = state.written[0]!.newTransactions[0]!;
    expect(row.transferPayeeId).toBe('tp-max');
    expect(row.transferAccountId).toBe('acct-max');
    expect(row.transferAccountName).toBe('Max - 7101');
    expect(row.categoryId).toBeNull(); // transfers take no category
    expect(row.reviewStatus).toBe('pending'); // review-first: approvable, never auto-approved
  });

  it('classifies the FULL fetched set in ONE call, BEFORE matching (fetch order preserved)', async () => {
    const state = freshState();
    const { onEvent } = collect();
    const calls: Array<{ provider: string; descriptions: string[] }> = [];
    // one pending match (uncleared, no import_id, same date+amount) + one new row
    const pendingProvider = makeTx({ identifier: 'tx-p', description: 'Pending Store' });
    const newProvider = makeTx({ identifier: 'tx-n', description: 'Cafe', amount: -55 });
    const ynabPending: YnabTransaction = {
      id: 'y-p',
      date: '2026-05-10',
      amount: -100000,
      payee_name: 'Pending Store',
      memo: null,
      import_id: null,
      cleared: 'uncleared',
    };
    const res = await runAccountSync(
      makeInput({ provider: 'oneZero' }),
      makeDeps(
        {
          fetchWindow: async () => [pendingProvider, newProvider],
          getYnabTransactions: async () => [ynabPending],
          classifyRows: (provider, classified) => {
            calls.push({ provider, descriptions: classified.map((r) => r.description) });
            // a skip directive on a PENDING row must degrade to regular (row already exists in YNAB)
            return classified.map((): ResolvedRowDirective => ({ kind: 'skip', reason: 'nope' }));
          },
        },
        state
      ),
      onEvent
    );

    // ONE call over the whole fetched set, in fetch order, BEFORE matching — so batch
    // rules (the cc-split date-pairing) see every row exactly as the legacy scripts did,
    // and a transfer directive can drive the matcher's transfer-placeholder tier.
    expect(calls).toEqual([{ provider: 'oneZero', descriptions: ['Pending Store', 'Cafe'] }]);
    // the NEW row was rule-skipped; the PENDING row survives (skip never applies to pending)
    expect(res.stats).toEqual({ fetched: 2, matched: 0, neu: 0, pending: 1, skipped: 1 });
    const session = state.written[0]!;
    expect(session.pendingUpdates).toHaveLength(1);
    expect(session.pendingUpdates[0]!.provider.description).toBe('Pending Store');
    expect(session.skippedTransactions).toEqual([{ transaction: newProvider, reason: 'nope' }]);
  });

  it('resolves a cc-split date-pair even when it straddles the new/pending boundary', async () => {
    // Real engine + real resolver: one כרטיסי אשראי ל row is NEW, its same-date
    // partner already sits PENDING in YNAB. Classified together they pair up:
    // smaller → Cal - 7104, larger → VISA. (Classified separately each side would
    // see a lone row on the date and degrade to regular.)
    const rules: ProviderRules = {
      providers: {
        hapoalim: {
          ccSplitRule: {
            descriptionPattern: 'כרטיסי אשראי ל',
            smallerTargetAccount: 'Cal - 7104',
            largerTargetAccount: 'VISA - 7102',
          },
        },
      },
    };
    const targets = indexAccounts([
      {
        id: 'acct-cal',
        name: 'Cal - 7104',
        transfer_payee_id: 'tp-cal',
        deleted: false,
        closed: false,
      },
      {
        id: 'acct-visa',
        name: 'VISA - 7102',
        transfer_payee_id: 'tp-visa',
        deleted: false,
        closed: false,
      },
    ]);
    const newCc = makeTx({ identifier: 'cc-n', description: 'כרטיסי אשראי ל', amount: -300 });
    const pendingCc = makeTx({ identifier: 'cc-p', description: 'כרטיסי אשראי ל', amount: -900 });
    const ynabPending: YnabTransaction = {
      id: 'y-cc',
      date: '2026-05-10',
      amount: -900000,
      payee_name: 'כרטיסי אשראי ל',
      memo: null,
      import_id: null,
      cleared: 'uncleared',
    };

    const state = freshState();
    await runAccountSync(
      makeInput({ provider: 'hapoalim' }),
      makeDeps(
        {
          fetchWindow: async () => [newCc, pendingCc],
          getYnabTransactions: async () => [ynabPending],
          classifyRows: (provider, rows) =>
            resolveDirectives(classifyProviderRows(provider, rows, rules), targets),
        },
        state
      ),
      collect().onEvent
    );

    const session = state.written[0]!;
    expect(session.newTransactions).toHaveLength(1);
    expect(session.pendingUpdates).toHaveLength(1);
    // smaller abs(amount) = the NEW row (-300) → Cal - 7104; larger = the PENDING row (-900) → VISA
    expect(session.newTransactions[0]!.transferPayeeId).toBe('tp-cal');
    expect(session.newTransactions[0]!.transferAccountName).toBe('Cal - 7104');
    expect(session.pendingUpdates[0]!.transferPayeeId).toBe('tp-visa');
    expect(session.pendingUpdates[0]!.transferAccountName).toBe('VISA - 7102');
  });

  it('a rule-classified transfer claims the pending YNAB transfer PLACEHOLDER (amounts differ)', async () => {
    // End-to-end wiring of the transfer-placeholder tier: classify-before-match hands the
    // matcher a transfer directive, the matcher claims the pending transfer to the same
    // account despite the amount gap, and the session's pending row comes out pre-marked
    // as that transfer (approvable without a category).
    const rules: ProviderRules = {
      providers: {
        hapoalim: {
          transferRules: [{ descriptionPattern: 'מקס איט', targetAccount: 'Max - 7101 (A)' }],
        },
      },
    };
    const targets = indexAccounts([
      {
        id: 'acct-max',
        name: 'Max - 7101 (A)',
        transfer_payee_id: 'tp-max',
        deleted: false,
        closed: false,
      },
    ]);
    const bankRow = makeTx({ identifier: 'max-1', description: 'מקס איט פיננסי', amount: -600 });
    const placeholder: YnabTransaction = {
      id: 'y-max-placeholder',
      date: '2026-05-11', // +1d from the bank row
      amount: -120000, // estimate — nowhere near −600
      payee_name: 'Transfer : Max - 7101 (A)',
      memo: null,
      import_id: null,
      cleared: 'uncleared',
      transfer_account_id: 'acct-max',
    };

    const state = freshState();
    const res = await runAccountSync(
      makeInput({ provider: 'hapoalim' }),
      makeDeps(
        {
          fetchWindow: async () => [bankRow],
          getYnabTransactions: async () => [placeholder],
          classifyRows: (provider, rows) =>
            resolveDirectives(classifyProviderRows(provider, rows, rules), targets),
        },
        state
      ),
      collect().onEvent
    );

    expect(res.stats).toEqual({ fetched: 1, matched: 0, neu: 0, pending: 1, skipped: 0 });
    const session = state.written[0]!;
    expect(session.newTransactions).toHaveLength(0);
    expect(session.pendingUpdates).toHaveLength(1);
    const row = session.pendingUpdates[0]!;
    expect(row.ynabTransaction.id).toBe('y-max-placeholder');
    expect(row.transferPayeeId).toBe('tp-max');
    expect(row.transferAccountId).toBe('acct-max');
    expect(row.transferAccountName).toBe('Max - 7101 (A)');
    expect(row.reviewStatus).toBe('pending'); // review-first, never auto-approved
  });

  it('future-date guard uses the Israel calendar date (23:00 UTC is already tomorrow in Israel)', async () => {
    // 2026-05-31T23:00Z is 2026-06-01 02:00 IDT (May is daylight time, +3h) — matching
    // parseProviderDate's convention for tx.date. A row dated 06-01 is "today", NOT future;
    // 06-02 is. Note this instant rolls to June 1 under BOTH the old hardcoded +2h and the
    // correct +3h, so it does NOT by itself discriminate the bug — the SUMMER test below
    // (21:30Z) is the one that only crosses midnight under the correct +3h offset.
    const state = freshState();
    const today = makeTx({ identifier: 'tx-today', date: '2026-06-01', description: 'Late cafe' });
    const future = makeTx({ identifier: 'tx-fut', date: '2026-06-02', description: 'Tomorrow' });
    const res = await runAccountSync(
      makeInput(),
      makeDeps(
        {
          fetchWindow: async () => [today, future],
          now: Date.parse('2026-05-31T23:00:00.000Z'),
        },
        state
      ),
      collect().onEvent
    );

    expect(res.stats).toEqual({ fetched: 2, matched: 0, neu: 1, pending: 0, skipped: 1 });
    const session = state.written[0]!;
    expect(session.newTransactions[0]!.provider.identifier).toBe('tx-today'); // kept
    expect(session.skippedTransactions).toHaveLength(1);
    expect(session.skippedTransactions[0]!.transaction).toEqual(future);
    expect(session.skippedTransactions[0]!.reason).toContain('today 2026-06-01');
  });

  it('future-date guard in SUMMER: 21:30 UTC is already tomorrow in Israel (+3h), so a row dated the Israel "today" is kept', async () => {
    // 2026-06-30T21:30Z is 2026-07-01 00:30 IDT. The old hardcoded +2h read it as 06-30 and
    // skipped every row dated 07-01 as "future" for that hour.
    const state = freshState();
    const today = makeTx({ identifier: 'tx-today', date: '2026-07-01', description: 'Late cafe' });
    const future = makeTx({ identifier: 'tx-fut', date: '2026-07-02', description: 'Tomorrow' });
    const res = await runAccountSync(
      makeInput(),
      makeDeps(
        { fetchWindow: async () => [today, future], now: Date.parse('2026-06-30T21:30:00.000Z') },
        state
      ),
      collect().onEvent
    );

    expect(res.stats).toEqual({ fetched: 2, matched: 0, neu: 1, pending: 0, skipped: 1 });
    const session = state.written[0]!;
    expect(session.newTransactions[0]!.provider.identifier).toBe('tx-today');
    expect(session.skippedTransactions).toHaveLength(1);
    expect(session.skippedTransactions[0]!.transaction).toEqual(future);
    expect(session.skippedTransactions[0]!.reason).toContain('today 2026-07-01');
  });

  // DECISIONS #124: the fetch runs through Israel's today. Between Israel midnight and the UTC
  // date change a UTC today ended the last window on yesterday's date, so a row posted after
  // midnight was neither fetched nor offered until the next sync.
  it.each([
    ['01:00 IST', '2026-01-14T23:00:00.000Z', '2026-01-01', '2026-01-15'],
    ['01:00 IDT', '2026-07-14T22:00:00.000Z', '2026-07-01', '2026-07-15'],
  ])(
    'a sync at %s fetches through the Israel day that began an hour ago and offers its rows',
    async (_label, clock, startDate, israelToday) => {
      const state = freshState();
      const sinceMidnight = makeTx({ identifier: 'tx-0030', date: israelToday });
      const res = await runAccountSync(
        makeInput({ startDate }),
        makeDeps(
          {
            fetchWindow: async (_input, start, end) => {
              state.fetchCalls.push({ start, end });
              return end >= israelToday ? [sinceMidnight] : [];
            },
            now: Date.parse(clock),
          },
          state
        ),
        collect().onEvent
      );

      expect(state.fetchCalls).toEqual([{ start: startDate, end: israelToday }]);
      expect(res.stats).toEqual({ fetched: 1, matched: 0, neu: 1, pending: 0, skipped: 0 });
      expect(state.written[0]!.fetchDateRange).toEqual({ start: startDate, end: israelToday });
      expect(state.written[0]!.newTransactions[0]!.provider.identifier).toBe('tx-0030');
    }
  );

  it('without classifyRows the pipeline is unchanged (no skips, plain rows)', async () => {
    const state = freshState();
    const { onEvent } = collect();
    const res = await runAccountSync(makeInput(), makeDeps({}, state), onEvent);
    expect(res.stats).toEqual({ fetched: 1, matched: 0, neu: 1, pending: 0, skipped: 0 });
    const row = state.written[0]!.newTransactions[0]!;
    expect(row.transferPayeeId).toBeUndefined();
    expect(state.written[0]!.skippedTransactions).toEqual([]);
  });
});

describe('runAccountSync — partly synced accounts', () => {
  const yearInput = (over: Partial<AccountSyncInput> = {}): AccountSyncInput =>
    makeInput({ startDate: '2025-01-01', endDate: '2025-12-31', maxMonths: 4, ...over });
  const row = (start: string): ProviderTransaction =>
    providerTx({
      date: start === '2025-01-01' ? '2025-02-10' : '2025-10-10',
      amount: -50,
      description: `Coffee ${start}`,
      identifier: `id-${start}`,
    });

  it('records the partly synced failure with its code and class, a later block winning over a timeout', async () => {
    const run = async (failures: Record<string, string | undefined>) => {
      const logged: Array<{ event: string; fields: unknown }> = [];
      const deps = makeDeps(
        {
          log: (event, fields) => {
            logged.push({ event, fields });
          },
          fetchWindow: async (_input, start) => {
            const failure = failures[start];
            if (failure === 'blocked') {
              const err = new Error('HTTP 429');
              (err as Error & { syncErrorType?: string }).syncErrorType = 'blocked';
              throw err;
            }
            if (failure) throw new Error(failure);
            return [row(start)];
          },
        },
        freshState()
      );
      await runAccountSync(yearInput(), deps, collect().onEvent);
      return logged.filter((l) => l.event === 'worker.account_failed');
    };

    const timeout = await run({ '2025-05-01': 'Request timed out' });
    expect(timeout).toHaveLength(1);
    expect((itemAt(timeout, 0).fields as { msg: string }).msg).toContain('partly synced');
    expect(itemAt(timeout, 0).fields).toMatchObject({
      provider: 'max',
      accountId: 'acct-1',
      code: 'ACCOUNT_FAILED',
      attrs: { errorType: 'network' },
    });

    const blocked = await run({ '2025-05-01': 'Request timed out', '2025-09-01': 'blocked' });
    expect(blocked).toHaveLength(1);
    expect(itemAt(blocked, 0).fields).toMatchObject({ attrs: { errorType: 'blocked' } });
  });

  it('refuses a retry that does not name its partial session, before any sign-in', async () => {
    const state = freshState();
    const deps = makeDeps(
      {
        loadPriorSession: async (_id, priorSessionId) => ({
          status: 'superseded',
          reason: priorSessionId ? 'named' : 'A retry must name the partial sync session',
        }),
      },
      state
    );
    const res = await runAccountSync(
      yearInput({ windows: [{ start: '2025-05-01', end: '2025-08-31' }] }),
      deps,
      collect().onEvent
    );
    expect(res.error?.message).toContain('must name');
    expect(state.fetchCalls).toEqual([]);
    expect(state.written).toEqual([]);
  });

  it('keeps the first pass claim of two lookalike charges when the retry brings nothing', async () => {
    const state = freshState();
    const lookalike = (memo: string) =>
      makeIdLessTx({ date: '2025-09-10', amount: -75, description: 'Shop', memo });
    const ynab: YnabTransaction = {
      id: 'ynab-shop',
      date: '2025-09-10',
      amount: -75_000,
      payee_name: 'Shop',
      category_id: null,
      category_name: null,
      memo: null,
      cleared: 'cleared',
      import_id: null,
    };
    const septWindow = { start: '2025-09-01', end: '2025-09-30' };
    const octWindow = { start: '2025-10-01', end: '2025-10-31' };

    await runAccountSync(
      makeInput({ startDate: '2025-09-01', endDate: '2025-10-31', maxMonths: 1 }),
      makeDeps(
        {
          fetchWindow: async (_input, start) => {
            if (start === octWindow.start) throw new Error('Request timed out');
            return [lookalike('first'), lookalike('second')];
          },
          getYnabTransactions: async () => [ynab],
        },
        state
      ),
      collect().onEvent
    );
    const first = itemAt(state.written, 0);
    expect(first.newTransactions.map((r) => r.provider.memo)).toEqual(['second']);

    const retry = await runAccountSync(
      makeInput({
        startDate: octWindow.start,
        endDate: octWindow.end,
        maxMonths: 1,
        windows: [octWindow],
        priorSessionId: first.id,
      }),
      makeDeps(
        {
          loadPriorSession: async () => ({ status: 'ok', session: first }),
          fetchWindow: async () => [],
          getYnabTransactions: async () => [ynab],
        },
        state
      ),
      collect().onEvent
    );

    expect(retry.error).toBeUndefined();
    expect(itemAt(state.written, 1).newTransactions.map((r) => r.provider.memo)).toEqual([
      'second',
    ]);
    expect(first.partialSync?.fetchedRows.map((g) => g.window)).toEqual([septWindow]);
  });
});
