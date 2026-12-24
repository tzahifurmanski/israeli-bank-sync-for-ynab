// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useSessionStore, type SessionSummary } from './session-store';
import { stubDeferredBulk } from './test-support/session-store';
import {
  candidateRow as candidate,
  session as sess,
  policyCategories,
  RTA_ID,
  RTA_NAME,
  itemAt,
} from '@sync/test-support';
import type { SyncSession, SyncSessionCandidate, SplitLine } from '@sync/types';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), dismiss: vi.fn() } }));

// ── Fixtures ──────────────────────────────────────────────────────────────────
// candidate/sess above are the shared `src/sync/test-support` builders — this file's original
// defaults matched them exactly (byte for byte), so no describe-scoped overlay needed. (main's
// ESLint pass separately deleted this file's dead, never-called `pending` helper; the
// migration here drops the corresponding `pendingRow as pending` alias for the same reason.)

function summaryOf(s: SyncSession): SessionSummary {
  return {
    id: s.id,
    createdAt: s.createdAt,
    provider: s.provider,
    ynabAccountId: s.ynabAccountId,
    ynabAccountName: s.ynabAccountName,
    status: s.status,
    stats: s.stats,
  };
}

/** The two-account fixture most review tests share: s1 on acct-A, s2 on acct-B. */
function twoSessions(
  s1Rows: SyncSessionCandidate[],
  s2Rows: SyncSessionCandidate[]
): SyncSession[] {
  return [
    sess({ id: 's1', ynabAccountId: 'acct-A', newTransactions: s1Rows }),
    sess({ id: 's2', ynabAccountId: 'acct-B', newTransactions: s2Rows }),
  ];
}

interface FetchHarness {
  patches: Array<{ url: string; body: { action: string; rowIds?: string[] } }>;
}

/** Stub global.fetch: GET list + GET each session + record PATCH bulk calls. */
function stubFetch(sessions: SyncSession[]): FetchHarness {
  const summaries = sessions.map(summaryOf);
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const harness: FetchHarness = { patches: [] };
  global.fetch = vi.fn(async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = String(input);
    if (init?.method === 'PATCH') {
      harness.patches.push({ url, body: JSON.parse(init.body ?? '{}') });
      return { ok: true, status: 200, json: async () => ({ updated: 1 }) } as unknown as Response;
    }
    if (url === '/api/sessions') {
      return { ok: true, status: 200, json: async () => summaries } as unknown as Response;
    }
    const m = url.match(/^\/api\/sessions\/([^/]+)$/);
    const found = m ? byId.get(itemAt(m, 1)) : undefined;
    if (found) return { ok: true, status: 200, json: async () => found } as unknown as Response;
    return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
  }) as unknown as typeof fetch;
  return harness;
}

const RESET = {
  lastStatus: null,
  sessions: [],
  activeSession: null,
  activeSessions: [],
  reviewScope: [],
  accountFilter: null,
  selectedRows: new Set<string>(),
  filter: { tab: 'all' as const, type: 'all' as const },
  sort: { field: 'date' as const, direction: 'asc' as const },
  search: '',
  notification: null,
  error: null,
};

beforeEach(() => {
  useSessionStore.setState(RESET);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const store = () => useSessionStore.getState();

// ── fetchSessionsForReview ──────────────────────────────────────────────────

describe('fetchSessionsForReview', () => {
  it('loads only non-imported, in-scope sessions and sets reviewScope to the distinct accounts present', async () => {
    stubFetch([
      sess({ id: 's1', ynabAccountId: 'acct-A', newTransactions: [candidate()] }),
      sess({ id: 's2', ynabAccountId: 'acct-B', provider: 'max', newTransactions: [candidate()] }),
      sess({ id: 's3', ynabAccountId: 'acct-A', status: 'imported' }), // imported → skipped
      sess({ id: 's4', ynabAccountId: 'acct-C' }), // out of scope
    ]);

    await store().fetchSessionsForReview(['acct-A', 'acct-B']);

    const s = store();
    expect(s.activeSessions.map((x) => x.id).sort()).toEqual(['s1', 's2']);
    expect(s.reviewScope).toEqual(['acct-A', 'acct-B']);
    expect(s.accountFilter).toBeNull();
    expect(s.loading).toBe(false);
  });

  it('does NOT touch the single-session activeSession', async () => {
    const single = sess({ id: 'solo', newTransactions: [candidate()] });
    useSessionStore.setState({ activeSession: single });
    stubFetch([sess({ id: 's1', newTransactions: [candidate()] })]);
    await store().fetchSessionsForReview(['acct-A']);
    expect(store().activeSession).toBe(single); // untouched
  });

  // Re-running an importer leaves older non-imported sessions on disk for the same
  // account; aggregating ALL of them would duplicate every row. Keep only the latest.
  it('keeps only the LATEST non-imported session per account (no stale-duplicate rows)', async () => {
    stubFetch([
      sess({
        id: 'old',
        ynabAccountId: 'acct-A',
        createdAt: '2026-06-03T15:01:00.000Z',
        newTransactions: [candidate({ rowId: 'new-1' })],
      }),
      sess({
        id: 'new',
        ynabAccountId: 'acct-A',
        createdAt: '2026-06-06T03:28:00.000Z',
        newTransactions: [candidate({ rowId: 'new-1' })],
      }),
    ]);

    await store().fetchSessionsForReview(['acct-A']);

    const s = store();
    expect(s.activeSessions.map((x) => x.id)).toEqual(['new']); // latest only
    expect(s.reviewScope).toEqual(['acct-A']);
  });

  // The same rule the dashboard and sync plan use (`waitingSession`): an older open session
  // is SUPERSEDED by a newer one of any status, so importing the newer one must not resurrect
  // the older one's stale rows.
  it('does not fall back to an older open session once a NEWER session is done', async () => {
    stubFetch([
      sess({
        id: 'old-open',
        ynabAccountId: 'acct-A',
        createdAt: '2026-06-03T15:01:00.000Z',
        newTransactions: [candidate({ rowId: 'new-1' })],
      }),
      sess({
        id: 'new-imported',
        ynabAccountId: 'acct-A',
        status: 'imported',
        createdAt: '2026-06-06T03:28:00.000Z',
      }),
      sess({
        id: 'b-open',
        ynabAccountId: 'acct-B',
        newTransactions: [candidate({ rowId: 'new-1' })],
      }),
    ]);

    await store().fetchSessionsForReview(['acct-A', 'acct-B']);

    const s = store();
    expect(s.activeSessions.map((x) => x.id)).toEqual(['b-open']);
    expect(s.reviewScope).toEqual(['acct-B']);
  });
});

// ── getMergedTransactions / setAccountFilter ──────────────────────────────────

describe('getMergedTransactions', () => {
  it('merges across sessions and narrows when an account filter is set', () => {
    useSessionStore.setState({
      activeSessions: [
        sess({
          id: 's1',
          ynabAccountId: 'acct-A',
          newTransactions: [candidate({ rowId: 'new-1' })],
        }),
        sess({
          id: 's2',
          ynabAccountId: 'acct-B',
          newTransactions: [candidate({ rowId: 'new-1' })],
        }),
      ],
      reviewScope: ['acct-A', 'acct-B'],
    });
    expect(store().getMergedTransactions().newTransactions).toHaveLength(2);

    store().setAccountFilter('acct-B');
    const narrowed = store().getMergedTransactions().newTransactions;
    expect(narrowed).toHaveLength(1);
    expect(narrowed[0]?.__ynabAccountId).toBe('acct-B');
  });
});

// ── selection across accounts (gid-keyed) ─────────────────────────────────────

describe('selectAllVisibleReview', () => {
  it('selects every visible row by composite gid, then clears on a second call', () => {
    useSessionStore.setState({
      activeSessions: [
        sess({
          id: 's1',
          ynabAccountId: 'acct-A',
          newTransactions: [candidate({ rowId: 'new-1' })],
        }),
        sess({
          id: 's2',
          ynabAccountId: 'acct-B',
          newTransactions: [candidate({ rowId: 'new-1' })],
        }),
      ],
    });
    store().selectAllVisibleReview();
    expect([...store().selectedRows].sort()).toEqual(['s1::new-1', 's2::new-1']);
    store().selectAllVisibleReview();
    expect(store().selectedRows.size).toBe(0);
  });
});

// ── bulk variants: group by session, one PATCH per session ────────────────────

it('restores this review’s filters on reload without carrying the selection over', async () => {
  const data = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
  });
  try {
    stubFetch(twoSessions([candidate()], [candidate()]));
    const accounts = ['acct-A', 'acct-B'];
    await store().fetchSessionsForReview(accounts);
    store().setSearch('250');
    store().setFilter({ from: '2026-03-01', to: '2026-03-31', categoryId: null, tab: 'approved' });
    store().setAccountFilter('acct-B');
    store().setSort({ ...store().sort, groupByPayee: true });
    useSessionStore.setState(RESET);
    await store().fetchSessionsForReview(accounts);
    expect(store().search).toBe('250');
    expect(store().filter).toMatchObject({
      from: '2026-03-01',
      to: '2026-03-31',
      categoryId: null,
      tab: 'approved',
    });
    expect(store().accountFilter).toBe('acct-B');
    expect(store().sort.groupByPayee).toBe(true);
    await store().fetchSession('s1');
    expect(store().search).toBe('');
    expect(store().filter).toEqual(RESET.filter);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps search and filters when a reload finds one account with nothing waiting', async () => {
  const data = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
  });
  try {
    const sessions = twoSessions([candidate()], [candidate()]);
    stubFetch(sessions);
    await store().fetchSessionsForReview(['acct-A', 'acct-B']);
    store().setSearch('250');
    store().setFilter({ tab: 'approved' });
    useSessionStore.setState(RESET);
    stubFetch(sessions.map((s) => (s.id === 's2' ? { ...s, status: 'imported' } : s)));
    // The same accounts, however the address orders or repeats them.
    await store().fetchSessionsForReview(['acct-B', 'acct-A', 'acct-B']);
    expect(store().activeSessions.map((s) => s.id)).toEqual(['s1']);
    expect(store().search).toBe('250');
    expect(store().filter.tab).toBe('approved');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('excludes hidden accounts from Set category and Skip with colliding row ids', async () => {
  const harness = stubFetch([]);
  useSessionStore.setState({
    activeSessions: twoSessions([candidate()], [candidate()]),
    selectedRows: new Set(['s1::new-1', 's2::new-1']),
    accountFilter: 'acct-A',
  });
  const outcome = await store().bulkSetCategorySelectedReview('cat-groceries', 'Groceries');
  expect(outcome.applied).toEqual([{ sessionId: 's1', rowId: 'new-1' }]);
  await store().bulkSkipSelectedReview();
  expect(harness.patches.map((p) => p.url)).toEqual([
    '/api/sessions/s1/transaction/new-1',
    '/api/sessions/s1/transaction/bulk',
  ]);
  expect(store().activeSessions[1]?.newTransactions[0]).toMatchObject({
    reviewStatus: 'pending',
    categoryId: null,
  });
});

describe('bulkApproveSelectedReview', () => {
  it('leaves checked rows in a collapsed payee group alone', async () => {
    const harness = stubFetch([]);
    useSessionStore.setState({
      activeSessions: twoSessions(
        [
          candidate({ rowId: 'a', categoryId: 'cat-1', payeeName: 'Shop' }),
          candidate({ rowId: 'b', categoryId: 'cat-1', payeeName: 'Cafe' }),
        ],
        []
      ),
      selectedRows: new Set(['s1::a', 's1::b']),
      sort: { ...RESET.sort, groupByPayee: true },
    });
    store().toggleSection('Shop');
    await store().bulkApproveSelectedReview();
    expect(harness.patches.map((p) => p.body.rowIds)).toEqual([['b']]);
    store().toggleSection('Shop');
  });

  it('excludes selected rows hidden by search from both approval and the PATCH', async () => {
    const harness = stubFetch([]);
    useSessionStore.setState({
      activeSessions: twoSessions(
        [
          candidate({ rowId: 'a', categoryId: 'c1', payeeName: 'Cafe' }),
          candidate({ rowId: 'b', categoryId: 'c1', payeeName: 'Shop' }),
        ],
        []
      ),
      selectedRows: new Set(['s1::a', 's1::b']),
    });
    store().setSearch('Cafe');
    await store().bulkApproveSelectedReview();
    expect(store().activeSessions[0]?.newTransactions.map((r) => r.reviewStatus)).toEqual([
      'approved',
      'pending',
    ]);
    expect(harness.patches.map((p) => p.body)).toEqual([
      { action: 'approve-selected', rowIds: ['a'] },
    ]);
  });

  it('groups selected gids by session and fires one approve-selected PATCH per session with bare rowIds', async () => {
    const harness = stubFetch([]);
    useSessionStore.setState({
      activeSessions: twoSessions(
        [candidate({ rowId: 'new-1', categoryId: 'c1' })],
        [candidate({ rowId: 'new-1', categoryId: 'c2' })]
      ),
      selectedRows: new Set(['s1::new-1', 's2::new-1']),
    });

    await store().bulkApproveSelectedReview();

    // Optimistic: both rows approved in their own session.
    const s = store();
    expect(s.activeSessions[0]?.newTransactions[0]?.reviewStatus).toBe('approved');
    expect(s.activeSessions[1]?.newTransactions[0]?.reviewStatus).toBe('approved');
    expect(s.selectedRows.size).toBe(0);

    // One PATCH per session, each with only its own bare rowId.
    expect(harness.patches).toHaveLength(2);
    const s1 = harness.patches.find((p) => p.url.includes('/s1/'))!;
    const s2 = harness.patches.find((p) => p.url.includes('/s2/'))!;
    expect(s1.body).toEqual({ action: 'approve-selected', rowIds: ['new-1'] });
    expect(s2.body).toEqual({ action: 'approve-selected', rowIds: ['new-1'] });
  });

  it('reports a combined skipped count for selected rows without a category', async () => {
    stubFetch([]);
    useSessionStore.setState({
      activeSessions: [
        sess({
          id: 's1',
          newTransactions: [
            candidate({ rowId: 'new-1', categoryId: 'c1' }),
            candidate({ rowId: 'new-2', categoryId: null }),
          ],
        }),
      ],
      selectedRows: new Set(['s1::new-1', 's1::new-2']),
    });
    await store().bulkApproveSelectedReview();
    expect(store().notification).toBe(
      'Approved 1, skipped 1 not ready (no category or incomplete split)'
    );
  });

  it('approves a selected transfer row that has no category (category-less but ready)', async () => {
    stubFetch([]);
    useSessionStore.setState({
      activeSessions: [
        sess({
          id: 's1',
          newTransactions: [
            candidate({ rowId: 'new-1', categoryId: null, transferPayeeId: 'tp-oz' }),
            candidate({ rowId: 'new-2', categoryId: null }),
          ],
        }),
      ],
      selectedRows: new Set(['s1::new-1', 's1::new-2']),
    });
    await store().bulkApproveSelectedReview();
    const rows = itemAt(store().activeSessions, 0).newTransactions;
    expect(rows.find((r) => r.rowId === 'new-1')!.reviewStatus).toBe('approved'); // transfer → ready
    expect(rows.find((r) => r.rowId === 'new-2')!.reviewStatus).toBe('pending'); // no category/transfer
    expect(store().notification).toBe(
      'Approved 1, skipped 1 not ready (no category or incomplete split)'
    );
  });
});

describe('bulkSkipSelectedReview', () => {
  it('fires one skip-selected PATCH per session', async () => {
    const harness = stubFetch([]);
    useSessionStore.setState({
      activeSessions: [sess({ id: 's1', newTransactions: [candidate({ rowId: 'new-1' })] })],
      selectedRows: new Set(['s1::new-1']),
    });
    await store().bulkSkipSelectedReview();
    expect(store().activeSessions[0]?.newTransactions[0]?.reviewStatus).toBe('skipped');
    expect(harness.patches).toEqual([
      {
        url: expect.stringContaining('/s1/transaction/bulk'),
        body: { action: 'skip-selected', rowIds: ['new-1'] },
      },
    ]);
  });
});

describe('approveHighConfidenceReview', () => {
  const trusted = (rowId: string, payeeName: string) =>
    candidate({
      rowId,
      payeeName,
      categoryId: 'food',
      categorySuggestion: {
        categoryId: 'food',
        categoryName: 'food',
        source: 'payee_history',
        confidence: 'high',
        reason: 'history',
      },
    });

  it('falls back to the visible rows when every account’s checked rows are hidden', async () => {
    const harness = stubFetch([]);
    useSessionStore.setState({
      activeSessions: twoSessions(
        [trusted('a', 'Cafe'), trusted('b', 'Shop')],
        [trusted('a', 'Cafe'), trusted('b', 'Shop')]
      ),
      selectedRows: new Set(['s1::b', 's2::b']),
      search: 'Cafe',
    });
    await store().approveHighConfidenceReview();
    expect(harness.patches.map((p) => p.body)).toEqual([
      { action: 'approve-auto-categorized', rowIds: ['a'] },
      { action: 'approve-auto-categorized', rowIds: ['a'] },
    ]);
    expect(store().activeSessions.map((s) => s.newTransactions.map((r) => r.reviewStatus))).toEqual(
      [
        ['approved', 'pending'],
        ['approved', 'pending'],
      ]
    );
  });

  it('approves nothing in an account without a checked row when another has a visible one', async () => {
    const harness = stubFetch([]);
    useSessionStore.setState({
      activeSessions: twoSessions(
        [trusted('a', 'Cafe'), trusted('b', 'Shop')],
        [trusted('a', 'Cafe'), trusted('b', 'Shop')]
      ),
      selectedRows: new Set(['s1::a', 's2::b']),
      search: 'Cafe',
    });
    await store().approveHighConfidenceReview();
    expect(harness.patches.map((p) => [p.url, p.body.rowIds])).toEqual([
      ['/api/sessions/s1/transaction/bulk', ['a']],
    ]);
    expect(store().activeSessions[1]?.newTransactions.map((r) => r.reviewStatus)).toEqual([
      'pending',
      'pending',
    ]);
  });

  it('sends only the matching category to the high-confidence sweep', async () => {
    const harness = stubFetch([]);
    const rows = ['food', 'fuel'].map((categoryId) =>
      candidate({
        rowId: categoryId,
        categoryId,
        categorySuggestion: {
          categoryId,
          categoryName: categoryId,
          source: 'payee_history',
          confidence: 'high',
          reason: 'history',
        },
      })
    );
    useSessionStore.setState({
      activeSessions: twoSessions(rows, []),
      filter: { ...RESET.filter, categoryId: 'food' },
    });
    await store().approveHighConfidenceReview();
    expect(store().activeSessions[0]?.newTransactions.map((r) => r.reviewStatus)).toEqual([
      'approved',
      'pending',
    ]);
    expect(harness.patches.map((p) => p.body)).toEqual([
      { action: 'approve-auto-categorized', rowIds: ['food'] },
    ]);
  });

  it('fires approve-auto-categorized per in-scope session, respecting the account filter', async () => {
    const harness = stubFetch([]);
    const hi = {
      categoryId: 'c1',
      categoryName: 'X',
      source: 'payee_history' as const,
      confidence: 'high' as const,
      reason: '',
    };
    useSessionStore.setState({
      activeSessions: twoSessions(
        [candidate({ rowId: 'new-1', categoryId: 'c1', categorySuggestion: hi })],
        [candidate({ rowId: 'new-1', categoryId: 'c1', categorySuggestion: hi })]
      ),
      reviewScope: ['acct-A', 'acct-B'],
      accountFilter: 'acct-A', // only acct-A should be approved
    });
    await store().approveHighConfidenceReview();
    expect(store().activeSessions[0]?.newTransactions[0]?.reviewStatus).toBe('approved');
    expect(store().activeSessions[1]?.newTransactions[0]?.reviewStatus).toBe('pending'); // filtered out
    expect(harness.patches).toHaveLength(1);
    expect(harness.patches[0]?.url).toContain('/s1/');
    expect(harness.patches[0]?.body).toEqual({ action: 'approve-auto-categorized' });

    await store().undoLastStatus();
    expect(harness.patches).toHaveLength(2);
    expect(harness.patches[1]?.url).toContain('/s1/transaction/new-1');
    expect(harness.patches[1]?.body).toMatchObject({ reviewStatus: 'pending' });
  });

  it('does NOT approve a high-confidence payee_history row whose split is INCOMPLETE (isAutoApprovable trap)', async () => {
    // A leftover categoryId + a high-confidence payee_history suggestion, but the row's real
    // decision is an unbalanced split. The old hand-rolled predicate only checked
    // `categoryId !== null`, ignoring splitLines entirely. `isAutoApprovable` requires
    // `rowIsApprovable` FIRST, which routes an incomplete split to `isCompleteSplit` and
    // correctly refuses it.
    stubFetch([]);
    const hi = {
      categoryId: 'c1',
      categoryName: 'X',
      source: 'payee_history' as const,
      confidence: 'high' as const,
      reason: '',
    };
    const incompleteSplit: SplitLine[] = [
      { lineId: 'sl-1', amount: -30000, categoryId: 'cat-1', categoryName: 'A', memo: null },
    ];
    useSessionStore.setState({
      activeSessions: [
        sess({
          id: 's1',
          ynabAccountId: 'acct-A',
          newTransactions: [
            candidate({
              rowId: 'new-1',
              categoryId: 'c1',
              categorySuggestion: hi,
              splitLines: incompleteSplit,
              provider: { date: '2026-02-01', amount: -100, description: 'Shop', type: 'normal' },
            }),
          ],
        }),
      ],
      reviewScope: ['acct-A'],
      accountFilter: null,
    });
    await store().approveHighConfidenceReview();
    expect(store().activeSessions[0]?.newTransactions[0]?.reviewStatus).toBe('pending');
  });
});

describe('bulkApproveCategorized — income-only split-line policy is enforced client-side too', () => {
  it('does NOT approve a pending outflow row whose only categorization is a split containing an income-only (RTA) line', async () => {
    const harness = stubFetch([]);
    const rtaSplit: SplitLine[] = [
      {
        lineId: 'sl-1',
        amount: -70000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
        memo: null,
      },
      { lineId: 'sl-2', amount: -30000, categoryId: RTA_ID, categoryName: RTA_NAME, memo: null },
    ];
    useSessionStore.setState({
      activeSession: sess({
        categories: policyCategories(),
        newTransactions: [
          candidate({
            rowId: 'new-1',
            categoryId: null,
            splitLines: rtaSplit,
            provider: { date: '2026-02-01', amount: -100, description: 'Shop', type: 'normal' },
          }),
        ],
      }),
    });

    await store().bulkApproveCategorized('s1');

    expect(store().activeSession!.newTransactions[0]?.reviewStatus).toBe('pending');
    // The server decides too — the PATCH body is unchanged either way.
    expect(harness.patches).toEqual([
      {
        url: expect.stringContaining('/s1/transaction/bulk'),
        body: { action: 'approve-categorized' },
      },
    ]);
  });
});

// ── optimistic splitLines patch ───────────────────────────────────────

describe('updateTransaction — optimistic splitLines patch', () => {
  const SPLIT: SplitLine[] = [
    { lineId: 'sl-1', amount: -60000, categoryId: 'cat-1', categoryName: 'A', memo: null },
    { lineId: 'sl-2', amount: -40000, categoryId: 'cat-2', categoryName: 'B', memo: null },
  ];

  it('lands optimistically on the single-session activeSession', async () => {
    let resolvePatch: (v: {
      ok: boolean;
      status: number;
      json: () => Promise<unknown>;
    }) => void = () => {};
    global.fetch = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvePatch = resolve;
        })
    ) as unknown as typeof fetch;

    useSessionStore.setState({
      activeSession: sess({ id: 'solo', newTransactions: [candidate({ rowId: 'new-1' })] }),
      activeSessions: [],
    });

    const p = store().updateTransaction('solo', 'new-1', { splitLines: SPLIT });
    // Optimistic patch lands BEFORE the fetch resolves.
    expect(store().activeSession!.newTransactions[0]?.splitLines).toEqual(SPLIT);

    resolvePatch({ ok: true, status: 200, json: async () => ({}) });
    await p;
    expect(store().activeSession!.newTransactions[0]?.splitLines).toEqual(SPLIT);
  });

  it('lands optimistically on the matching session inside activeSessions (multi-account)', async () => {
    let resolvePatch: (v: {
      ok: boolean;
      status: number;
      json: () => Promise<unknown>;
    }) => void = () => {};
    global.fetch = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvePatch = resolve;
        })
    ) as unknown as typeof fetch;

    useSessionStore.setState({
      activeSession: null,
      activeSessions: [sess({ id: 's2', newTransactions: [candidate({ rowId: 'new-1' })] })],
    });

    const p = store().updateTransaction('s2', 'new-1', { splitLines: SPLIT });
    expect(store().activeSessions[0]?.newTransactions[0]?.splitLines).toEqual(SPLIT);

    resolvePatch({ ok: true, status: 200, json: async () => ({}) });
    await p;
    expect(store().activeSessions[0]?.newTransactions[0]?.splitLines).toEqual(SPLIT);
  });

  it('reverts the optimistic splitLines patch on the single-session slice when the PATCH fails', async () => {
    global.fetch = vi.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;

    const original = sess({ id: 'solo', newTransactions: [candidate({ rowId: 'new-1' })] });
    useSessionStore.setState({ activeSession: original, activeSessions: [] });

    await store().updateTransaction('solo', 'new-1', { splitLines: SPLIT });

    expect(itemAt(store().activeSession!.newTransactions, 0).splitLines).toBeUndefined();
  });

  it('reverts the optimistic splitLines patch on the multi-account slice when the PATCH fails', async () => {
    global.fetch = vi.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;

    const original = sess({ id: 's2', newTransactions: [candidate({ rowId: 'new-1' })] });
    useSessionStore.setState({ activeSession: null, activeSessions: [original] });

    await store().updateTransaction('s2', 'new-1', { splitLines: SPLIT });

    expect(itemAt(itemAt(store().activeSessions, 0).newTransactions, 0).splitLines).toBeUndefined();
  });
});

// ── updateTransaction routing (additive proof) ────────────────────────────────

// ── A non-2xx reverts exactly the rows it flipped, per session, against live state ─────

/** PATCH bulk answers per session id (default 200); GETs are not needed here. */
function stubBulkStatus(statusBySession: Record<string, number>) {
  global.fetch = vi.fn(async (input: unknown) => {
    const m = String(input).match(/^\/api\/sessions\/([^/]+)\/transaction\/bulk$/);
    const sessionId = m?.[1];
    const status = (sessionId === undefined ? undefined : statusBySession[sessionId]) ?? 200;
    return { ok: status < 400, status, json: async () => ({}) } as unknown as Response;
  });
}

describe('bulk failure handling', () => {
  it('bulkApproveSelectedReview: a 403 on one session reverts that session only — the session whose PATCH succeeded keeps its approval', async () => {
    stubBulkStatus({ s2: 403 });
    useSessionStore.setState({
      activeSessions: twoSessions(
        [candidate({ rowId: 'new-1', categoryId: 'c1' })],
        [candidate({ rowId: 'new-1', categoryId: 'c2' })]
      ),
      selectedRows: new Set(['s1::new-1', 's2::new-1']),
    });

    await store().bulkApproveSelectedReview();

    expect(store().activeSessions[0]?.newTransactions[0]?.reviewStatus).toBe('approved');
    expect(store().activeSessions[1]?.newTransactions[0]?.reviewStatus).toBe('pending');
    expect(store().notification).toMatch(/failed: 403/);
    const undo = stubFetch([]);
    await store().undoLastStatus();
    expect(undo.patches).toHaveLength(1);
    expect(undo.patches[0]?.url).toContain('/s1/transaction/new-1');
  });

  it('bulkSkipSelectedReview: a 500 restores the status each row HAD (an approved row goes back to approved, not pending)', async () => {
    stubBulkStatus({ s1: 500 });
    useSessionStore.setState({
      activeSessions: [
        sess({
          id: 's1',
          newTransactions: [
            candidate({ rowId: 'new-1', categoryId: 'c1', reviewStatus: 'approved' }),
            candidate({ rowId: 'new-2', categoryId: 'c1' }),
          ],
        }),
      ],
      selectedRows: new Set(['s1::new-1', 's1::new-2']),
    });

    await store().bulkSkipSelectedReview();

    const rows = itemAt(store().activeSessions, 0).newTransactions;
    expect(rows[0]?.reviewStatus).toBe('approved');
    expect(rows[1]?.reviewStatus).toBe('pending');
  });

  it('approveHighConfidenceReview: a 500 on one session reverts only that session', async () => {
    stubBulkStatus({ s2: 500 });
    const hi = {
      categoryId: 'c1',
      categoryName: 'X',
      source: 'payee_history' as const,
      confidence: 'high' as const,
      reason: '',
    };
    useSessionStore.setState({
      activeSessions: twoSessions(
        [candidate({ rowId: 'new-1', categoryId: 'c1', categorySuggestion: hi })],
        [candidate({ rowId: 'new-1', categoryId: 'c1', categorySuggestion: hi })]
      ),
      reviewScope: ['acct-A', 'acct-B'],
      accountFilter: null,
    });

    await store().approveHighConfidenceReview();

    expect(store().activeSessions[0]?.newTransactions[0]?.reviewStatus).toBe('approved');
    expect(store().activeSessions[1]?.newTransactions[0]?.reviewStatus).toBe('pending');
  });

  it('a rejected fetch (network error) reverts the same way as a non-2xx', async () => {
    global.fetch = vi.fn(async () => {
      throw new Error('network down');
    });
    useSessionStore.setState({
      activeSessions: [
        sess({ id: 's1', newTransactions: [candidate({ rowId: 'new-1', categoryId: 'c1' })] }),
      ],
      selectedRows: new Set(['s1::new-1']),
    });

    await store().bulkApproveSelectedReview();

    expect(store().activeSessions[0]?.newTransactions[0]?.reviewStatus).toBe('pending');
    expect(store().notification).toMatch(/network down/);
  });

  it('a payee edit that landed on a row the failed bulk flipped is kept — only reviewStatus is restored', async () => {
    const { settle } = stubDeferredBulk();
    useSessionStore.setState({
      activeSessions: [
        sess({
          id: 's1',
          newTransactions: [candidate({ rowId: 'new-1', categoryId: 'c1', payeeName: 'Old' })],
        }),
      ],
      selectedRows: new Set(['s1::new-1']),
    });

    const bulk = store().bulkApproveSelectedReview();
    await store().updateTransaction('s1', 'new-1', { payeeName: 'Renamed' });
    settle({ ok: false, status: 500 });
    await bulk;

    const row = itemAt(store().activeSessions, 0).newTransactions[0];
    expect(row?.reviewStatus).toBe('pending');
    expect(row?.payeeName).toBe('Renamed');
  });
});

describe('updateTransaction routing', () => {
  it('patches the matching session inside activeSessions when activeSession is null (review path)', async () => {
    stubFetch([]);
    useSessionStore.setState({
      activeSession: null,
      activeSessions: [
        // categoryId set: a bare `categoryId: null` row is genuinely unapprovable, and
        // `withApprovalDemotion` would immediately demote the approve patch back to `pending`
        // — this test is about ROUTING (activeSessions vs activeSession), not readiness, so the
        // fixture needs a real category to isolate that.
        sess({
          id: 's2',
          newTransactions: [candidate({ rowId: 'new-1', categoryId: 'cat-1', categoryName: 'C' })],
        }),
      ],
    });
    await store().updateTransaction('s2', 'new-1', { reviewStatus: 'approved' });
    expect(store().activeSessions[0]?.newTransactions[0]?.reviewStatus).toBe('approved');
  });

  it('still patches activeSession on the single-session path', async () => {
    stubFetch([]);
    useSessionStore.setState({
      activeSession: sess({ id: 'solo', newTransactions: [candidate({ rowId: 'new-1' })] }),
      activeSessions: [],
    });
    await store().updateTransaction('solo', 'new-1', { categoryId: 'c9', categoryName: 'Cat' });
    expect(store().activeSession!.newTransactions[0]?.categoryId).toBe('c9');
  });
});
