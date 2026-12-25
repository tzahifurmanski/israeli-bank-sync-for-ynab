// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useSessionStore } from './session-store';
import { resetSessionStore, stubFetch } from './test-support/session-store';
import { candidateRow, pendingRow, session } from '@sync/test-support';
import { gid } from '@sync/review-merge';
import type {
  CategorySuggestion,
  SyncSession,
  SyncSessionCandidate,
  SyncSessionCategory,
  SyncSessionPendingUpdate,
} from '@sync/types';

// ── Fixtures ──────────────────────────────────────────────────────────────────

const CATEGORIES: SyncSessionCategory[] = [
  {
    groupName: 'Everyday',
    groupId: 'grp-1',
    categories: [
      { id: 'cat-groceries', name: 'Groceries', fullName: '🍎 Groceries' },
      { id: 'cat-fuel', name: 'Fuel', fullName: '🚗 Fuel' },
    ],
  },
];

function candidate(over: Partial<SyncSessionCandidate> = {}): SyncSessionCandidate {
  return candidateRow({
    provider: { date: '2026-02-01', amount: -100, description: 'Bee Drugstore', type: 'normal' },
    payeeName: 'Bee Drugstore',
    ...over,
  });
}

function pending(over: Partial<SyncSessionPendingUpdate> = {}): SyncSessionPendingUpdate {
  return pendingRow({
    provider: { date: '2026-02-02', amount: -50, description: 'Bee Drugstore', type: 'normal' },
    payeeName: 'Bee Drugstore',
    ...over,
  });
}

/** The row the user categorized and approved. */
function approved(over: Partial<SyncSessionCandidate> = {}): SyncSessionCandidate {
  return candidate({
    rowId: 'new-3',
    categoryId: 'cat-groceries',
    categoryName: '🍎 Groceries',
    reviewStatus: 'approved',
    ...over,
  });
}

function sess(over: Partial<SyncSession> = {}): SyncSession {
  return session({
    ynabAccountId: 'acct-A',
    ynabAccountName: 'Visa A',
    categories: CATEGORIES,
    ...over,
  });
}

beforeEach(() => resetSessionStore());
afterEach(() => vi.restoreAllMocks());

const store = () => useSessionStore.getState();
const rowsOf = (s: SyncSession) => [...s.newTransactions, ...s.pendingUpdates];

// ── Single-session path ───────────────────────────────────────────────────────

describe('propagateCategoryToSiblings — single session', () => {
  it('fills every matching uncategorized row and leaves them pending', async () => {
    stubFetch();
    useSessionStore.setState({
      activeSession: sess({
        newTransactions: [candidate({ rowId: 'new-1' }), approved(), candidate({ rowId: 'new-2' })],
        pendingUpdates: [pending()],
      }),
    });

    const outcome = await store().propagateCategoryToSiblings('s1', 'new-3');

    expect(outcome?.categoryName).toBe('🍎 Groceries');
    expect(outcome?.targets).toEqual([
      { sessionId: 's1', rowId: 'new-1' },
      { sessionId: 's1', rowId: 'new-2' },
      { sessionId: 's1', rowId: 'upd-1' },
    ]);

    const filled = rowsOf(store().activeSession!).filter((r) => r.rowId !== 'new-3');
    expect(filled.map((r) => r.categoryId)).toEqual([
      'cat-groceries',
      'cat-groceries',
      'cat-groceries',
    ]);
    expect(filled.every((r) => r.reviewStatus === 'pending')).toBe(true);
  });

  it('stamps a session_learned suggestion so the cell explains itself', async () => {
    stubFetch();
    useSessionStore.setState({
      activeSession: sess({ newTransactions: [candidate({ rowId: 'new-1' }), approved()] }),
    });

    await store().propagateCategoryToSiblings('s1', 'new-3');

    const row = store().activeSession!.newTransactions[0];
    expect(row?.categorySuggestion).toEqual<CategorySuggestion>({
      categoryId: 'cat-groceries',
      categoryName: '🍎 Groceries',
      source: 'session_learned',
      confidence: 'medium',
      reason: 'Same payee as "Bee Drugstore", categorized earlier in this review',
    });
  });

  it('persists each filled row through its own PATCH', async () => {
    const patches = stubFetch();
    useSessionStore.setState({
      activeSession: sess({ newTransactions: [candidate({ rowId: 'new-1' }), approved()] }),
    });

    await store().propagateCategoryToSiblings('s1', 'new-3');

    expect(patches).toHaveLength(1);
    expect(patches[0]?.url).toBe('/api/sessions/s1/transaction/new-1');
    expect(patches[0]?.body).toMatchObject({
      categoryId: 'cat-groceries',
      categoryName: '🍎 Groceries',
    });
  });

  it('never touches a row the user already categorized', async () => {
    stubFetch();
    const taken = candidate({ rowId: 'new-1', categoryId: 'cat-fuel', categoryName: '🚗 Fuel' });
    useSessionStore.setState({ activeSession: sess({ newTransactions: [taken, approved()] }) });

    expect(await store().propagateCategoryToSiblings('s1', 'new-3')).toBeNull();
    expect(store().activeSession!.newTransactions[0]?.categoryId).toBe('cat-fuel');
  });

  it('undo restores the exact prior category and suggestion', async () => {
    stubFetch();
    const stale: CategorySuggestion = {
      categoryId: 'cat-fuel',
      categoryName: '🚗 Fuel',
      source: 'fuzzy_match',
      confidence: 'low',
      reason: 'guess',
    };
    useSessionStore.setState({
      activeSession: sess({
        newTransactions: [candidate({ rowId: 'new-1', categorySuggestion: stale }), approved()],
      }),
    });

    const outcome = await store().propagateCategoryToSiblings('s1', 'new-3');
    expect(store().activeSession!.newTransactions[0]?.categoryId).toBe('cat-groceries');

    outcome!.undo();

    const row = store().activeSession!.newTransactions[0];
    expect(row?.categoryId).toBeNull();
    expect(row?.categoryName).toBeNull();
    expect(row?.categorySuggestion).toEqual(stale);
  });

  it.each([
    ['an uncategorized source row', candidate({ rowId: 'new-3' })],
    [
      'a transfer source row',
      candidate({ rowId: 'new-3', transferPayeeId: 'xfer-1', reviewStatus: 'approved' }),
    ],
  ])('returns null for %s', async (_label, source) => {
    stubFetch();
    useSessionStore.setState({
      activeSession: sess({ newTransactions: [candidate({ rowId: 'new-1' }), source] }),
    });
    expect(await store().propagateCategoryToSiblings('s1', 'new-3')).toBeNull();
  });

  it('returns null when nothing matches (no empty toast)', async () => {
    stubFetch();
    const other = candidate({
      rowId: 'new-1',
      payeeName: 'Super Pharm',
      provider: { date: '2026-02-01', amount: -9, description: 'Super Pharm', type: 'normal' },
    });
    useSessionStore.setState({ activeSession: sess({ newTransactions: [other, approved()] }) });

    expect(await store().propagateCategoryToSiblings('s1', 'new-3')).toBeNull();
  });

  // Each fill awaits a PATCH, and the user keeps working during those round-trips. The
  // pre-loop eligibility pass only vouches for the first write, so a row the user claims
  // mid-flight would otherwise be overwritten — and if they approved it too, the category
  // they did NOT choose would be the one imported to YNAB.
  it('skips a row the user categorizes while the fill is in flight', async () => {
    const patched: string[] = [];
    global.fetch = vi.fn(async (input: unknown, init?: { method?: string }) => {
      if (init?.method === 'PATCH') {
        patched.push(String(input));
        // While new-1's PATCH is in flight, the user categorizes and approves new-2.
        useSessionStore.setState((s) => ({
          activeSession: {
            ...s.activeSession!,
            newTransactions: s.activeSession!.newTransactions.map((r) =>
              r.rowId === 'new-2'
                ? {
                    ...r,
                    categoryId: 'cat-fuel',
                    categoryName: '🚗 Fuel',
                    reviewStatus: 'approved',
                  }
                : r
            ),
          },
        }));
      }
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    });

    useSessionStore.setState({
      activeSession: sess({
        newTransactions: [candidate({ rowId: 'new-1' }), approved(), candidate({ rowId: 'new-2' })],
      }),
    });

    const outcome = await store().propagateCategoryToSiblings('s1', 'new-3');

    // Only new-1 was written; new-2 keeps the user's own choice.
    expect(patched).toEqual(['/api/sessions/s1/transaction/new-1']);
    const claimed = store().activeSession!.newTransactions.find((r) => r.rowId === 'new-2')!;
    expect(claimed.categoryId).toBe('cat-fuel');

    // The toast counts what actually happened, and undo can't resurrect the skipped row.
    expect(outcome?.targets).toEqual([{ sessionId: 's1', rowId: 'new-1' }]);
    outcome!.undo();
    expect(
      store().activeSession!.newTransactions.find((r) => r.rowId === 'new-2')!.categoryId
    ).toBe('cat-fuel');
  });

  it('leaves a fill the server refused out of the toast count and the undo', async () => {
    global.fetch = vi.fn(async (input: unknown) => {
      const refused = String(input).endsWith('/new-1');
      return {
        ok: !refused,
        status: refused ? 409 : 200,
        json: async () => (refused ? { error: 'nope' } : {}),
      } as unknown as Response;
    });
    useSessionStore.setState({
      activeSession: sess({
        newTransactions: [candidate({ rowId: 'new-1' }), approved(), candidate({ rowId: 'new-2' })],
      }),
    });

    const outcome = await store().propagateCategoryToSiblings('s1', 'new-3');

    expect(outcome?.targets).toEqual([{ sessionId: 's1', rowId: 'new-2' }]);
    expect(store().activeSession!.newTransactions[0]?.categoryId).toBeNull();
  });

  it('returns null for an unknown session or row', async () => {
    stubFetch();
    useSessionStore.setState({ activeSession: sess({ newTransactions: [approved()] }) });
    expect(await store().propagateCategoryToSiblings('nope', 'new-3')).toBeNull();
    expect(await store().propagateCategoryToSiblings('s1', 'new-99')).toBeNull();
  });
});

// ── Multi-account review path ─────────────────────────────────────────────────

describe('propagateCategoryToSiblings — multi-account review', () => {
  it('reaches rows in the other loaded sessions', async () => {
    stubFetch();
    useSessionStore.setState({
      activeSessions: [
        sess({ newTransactions: [approved(), candidate({ rowId: 'new-1' })] }),
        sess({
          id: 's2',
          ynabAccountId: 'acct-B',
          // Same session-local rowId as the source row — the pair (session, row) is the identity.
          newTransactions: [candidate({ rowId: 'new-3' })],
        }),
      ],
    });

    const outcome = await store().propagateCategoryToSiblings('s1', 'new-3');

    expect(outcome?.targets).toEqual([
      { sessionId: 's1', rowId: 'new-1' },
      { sessionId: 's2', rowId: 'new-3' },
    ]);
    expect(store().activeSessions[1]?.newTransactions[0]?.categoryId).toBe('cat-groceries');
  });

  it('ignores the account filter — a hidden account is filled too', async () => {
    stubFetch();
    useSessionStore.setState({
      accountFilter: 'acct-A',
      activeSessions: [
        sess({ newTransactions: [approved()] }),
        sess({
          id: 's2',
          ynabAccountId: 'acct-B',
          newTransactions: [candidate({ rowId: 'new-1' })],
        }),
      ],
    });

    const outcome = await store().propagateCategoryToSiblings('s1', 'new-3');
    expect(outcome?.targets).toEqual([{ sessionId: 's2', rowId: 'new-1' }]);
  });

  it('re-resolves the category id against each session own snapshot', async () => {
    stubFetch();
    const otherIds: SyncSessionCategory[] = [
      {
        groupName: 'Everyday',
        groupId: 'grp-9',
        categories: [{ id: 'cat-groceries-B', name: 'Groceries', fullName: '🍎 Groceries' }],
      },
    ];
    useSessionStore.setState({
      activeSessions: [
        sess({ newTransactions: [approved()] }),
        sess({
          id: 's2',
          ynabAccountId: 'acct-B',
          categories: otherIds,
          newTransactions: [candidate({ rowId: 'new-1' })],
        }),
      ],
    });

    await store().propagateCategoryToSiblings('s1', 'new-3');

    expect(store().activeSessions[1]?.newTransactions[0]?.categoryId).toBe('cat-groceries-B');
  });

  it('prefers the review slice over a stale single-session leftover', async () => {
    stubFetch();
    const staleCopy = sess({ newTransactions: [approved()] }); // no sibling rows
    useSessionStore.setState({
      activeSession: staleCopy,
      activeSessions: [
        sess({ newTransactions: [approved(), candidate({ rowId: 'new-1' })] }),
        sess({
          id: 's2',
          ynabAccountId: 'acct-B',
          newTransactions: [candidate({ rowId: 'new-2' })],
        }),
      ],
    });

    const outcome = await store().propagateCategoryToSiblings('s1', 'new-3');

    expect(outcome?.targets).toEqual([
      { sessionId: 's1', rowId: 'new-1' },
      { sessionId: 's2', rowId: 'new-2' },
    ]);
  });
});

// ── Spread on pick, and re-spread ─────────────────────────────────────────────

describe('propagateCategoryToSiblings — after a pick (row still pending)', () => {
  /** The row a person just picked a category on — not approved. */
  const picked = (categoryId: string, categoryName: string) =>
    candidate({ rowId: 'new-3', categoryId, categoryName });

  it('spreads from a row that is only picked, not approved', async () => {
    stubFetch();
    useSessionStore.setState({
      activeSession: sess({
        newTransactions: [picked('cat-groceries', '🍎 Groceries'), candidate({ rowId: 'new-1' })],
      }),
    });

    const outcome = await store().propagateCategoryToSiblings('s1', 'new-3');

    expect(outcome?.targets).toEqual([{ sessionId: 's1', rowId: 'new-1' }]);
    expect(store().activeSession!.newTransactions[1]?.categoryId).toBe('cat-groceries');
  });

  it('a changed pick moves the earlier fills with it, and undo puts them back', async () => {
    stubFetch();
    useSessionStore.setState({
      activeSession: sess({
        newTransactions: [picked('cat-groceries', '🍎 Groceries'), candidate({ rowId: 'new-1' })],
      }),
    });
    await store().propagateCategoryToSiblings('s1', 'new-3');
    const firstFill = store().activeSession!.newTransactions[1]?.categorySuggestion;

    // The person corrects their pick on the source row.
    await store().updateTransaction('s1', 'new-3', {
      categoryId: 'cat-fuel',
      categoryName: '🚗 Fuel',
    });
    const outcome = await store().propagateCategoryToSiblings('s1', 'new-3');

    expect(outcome?.targets).toEqual([{ sessionId: 's1', rowId: 'new-1' }]);
    const sibling = store().activeSession!.newTransactions[1];
    expect(sibling?.categoryId).toBe('cat-fuel');
    expect(sibling?.categorySuggestion?.source).toBe('session_learned');

    outcome!.undo();
    const restored = store().activeSession!.newTransactions[1];
    expect(restored?.categoryId).toBe('cat-groceries');
    expect(restored?.categorySuggestion).toEqual(firstFill);
  });

  it('never moves a row the person re-picked themselves after a fill', async () => {
    stubFetch();
    useSessionStore.setState({
      activeSession: sess({
        newTransactions: [picked('cat-groceries', '🍎 Groceries'), candidate({ rowId: 'new-1' })],
      }),
    });
    await store().propagateCategoryToSiblings('s1', 'new-3');
    // The person picks Fuel on the filled sibling — it is theirs now.
    await store().updateTransaction('s1', 'new-1', {
      categoryId: 'cat-fuel',
      categoryName: '🚗 Fuel',
    });

    // Re-approving/re-picking Groceries on the source spreads nothing.
    expect(await store().propagateCategoryToSiblings('s1', 'new-3')).toBeNull();
    expect(store().activeSession!.newTransactions[1]?.categoryId).toBe('cat-fuel');
  });

  it('approving after a pick spreads nothing more (no second toast)', async () => {
    stubFetch();
    useSessionStore.setState({
      activeSession: sess({
        newTransactions: [picked('cat-groceries', '🍎 Groceries'), candidate({ rowId: 'new-1' })],
      }),
    });
    await store().propagateCategoryToSiblings('s1', 'new-3');
    await store().updateTransaction('s1', 'new-3', { reviewStatus: 'approved' });

    expect(await store().propagateCategoryToSiblings('s1', 'new-3')).toBeNull();
  });

  // A pick spreads once its PATCH saves, and an Approve clicked right after spreads again once
  // its own PATCH saves. On a slow round-trip the two runs overlapped: each re-checked its
  // targets against live state, so they split the siblings between them — two "1 more" toasts,
  // each Undo restoring only half. They run one after the other, so one toast covers them all.
  it('a pick and an Approve spreading at once give one toast that undoes every fill', async () => {
    // Every request hangs until the test lets it through, so the two runs really overlap.
    const held: Array<() => void> = [];
    global.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          held.push(() =>
            resolve({ ok: true, status: 200, json: async () => ({}) } as unknown as Response)
          );
        })
    );
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    useSessionStore.setState({
      activeSession: sess({
        newTransactions: [
          picked('cat-groceries', '🍎 Groceries'),
          candidate({ rowId: 'new-1' }),
          candidate({ rowId: 'new-2' }),
        ],
      }),
    });

    const onPick = store().propagateCategoryToSiblings('s1', 'new-3');
    await tick(); // the pick's first fill is now in flight
    const onApprove = store().propagateCategoryToSiblings('s1', 'new-3');

    let settled = false;
    const both = Promise.all([onPick, onApprove]).finally(() => {
      settled = true;
    });
    while (!settled) {
      for (const release of held.splice(0)) release();
      await tick();
    }
    const [first, second] = await both;

    expect(first?.targets).toEqual([
      { sessionId: 's1', rowId: 'new-1' },
      { sessionId: 's1', rowId: 'new-2' },
    ]);
    expect(second).toBeNull();

    first!.undo();
    const siblings = store().activeSession!.newTransactions.filter((r) => r.rowId !== 'new-3');
    expect(siblings.map((r) => r.categoryId)).toEqual([null, null]);
    // Answer the undo's writes: an unanswered one holds back the next write of its row.
    for (const release of held.splice(0)) release();
    await tick();
  });
});

// ── updateTransaction's saved flag ────────────────────────────────────────────

describe('updateTransaction — saved flag', () => {
  it('resolves true once the server saved the patch', async () => {
    stubFetch();
    useSessionStore.setState({
      activeSession: sess({ newTransactions: [candidate({ rowId: 'new-1' })] }),
    });
    expect(await store().updateTransaction('s1', 'new-1', { memo: 'x' })).toBe(true);
  });

  it('resolves false when the server refused it, or the session is not loaded', async () => {
    global.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 409,
        json: async () => ({ error: 'nope' }),
      } as unknown as Response;
    });
    useSessionStore.setState({
      activeSession: sess({ newTransactions: [candidate({ rowId: 'new-1' })] }),
    });
    expect(await store().updateTransaction('s1', 'new-1', { memo: 'x' })).toBe(false);
    expect(await store().updateTransaction('nope', 'new-1', { memo: 'x' })).toBe(false);
  });
});

// ── Bulk "Set category" ───────────────────────────────────────────────────────

describe('bulkSetCategorySelectedReview', () => {
  it('sets the category on every selected row that can take it, across sessions', async () => {
    const patches = stubFetch();
    useSessionStore.setState({
      activeSessions: [
        sess({
          newTransactions: [
            candidate({ rowId: 'new-1' }),
            candidate({ rowId: 'new-2', transferPayeeId: 'xfer-1' }),
            candidate({ rowId: 'new-4', reviewStatus: 'approved' }),
            candidate({ rowId: 'new-5' }), // not selected
          ],
        }),
        sess({
          id: 's2',
          ynabAccountId: 'acct-B',
          newTransactions: [
            candidate({ rowId: 'new-1', categoryId: 'cat-fuel', categoryName: '🚗 Fuel' }),
          ],
        }),
      ],
      selectedRows: new Set([
        gid('s1', 'new-1'),
        gid('s1', 'new-2'),
        gid('s1', 'new-4'),
        gid('s2', 'new-1'),
      ]),
    });

    const outcome = await store().bulkSetCategorySelectedReview('cat-groceries', '🍎 Groceries');

    expect(outcome.applied).toEqual([
      { sessionId: 's1', rowId: 'new-1' },
      { sessionId: 's2', rowId: 'new-1' },
    ]);
    expect(outcome.skipped).toBe(2);
    expect(patches.map((p) => p.url)).toEqual([
      '/api/sessions/s1/transaction/new-1',
      '/api/sessions/s2/transaction/new-1',
    ]);
    const [a, b] = store().activeSessions;
    expect(a?.newTransactions.map((r) => r.categoryId)).toEqual([
      'cat-groceries',
      null,
      null,
      null,
    ]);
    expect(b?.newTransactions[0]?.categoryId).toBe('cat-groceries');
    // Rows stay pending and stay selected, so Approve Selected is the next click.
    expect(a?.newTransactions[0]?.reviewStatus).toBe('pending');
    expect(store().selectedRows.size).toBe(4);
  });

  it('never puts an income-only category on an outflow row', async () => {
    const patches = stubFetch();
    const withRta: SyncSessionCategory[] = [
      ...CATEGORIES,
      {
        groupName: 'Internal Master Category',
        groupId: 'grp-int',
        categories: [
          {
            id: 'cat-rta',
            name: 'Inflow: Ready to Assign',
            fullName: 'Internal Master Category / Inflow: Ready to Assign',
          },
        ],
      },
    ];
    const inflow = candidate({
      rowId: 'new-2',
      provider: { date: '2026-02-01', amount: 40, description: 'Refund', type: 'normal' },
    });
    useSessionStore.setState({
      activeSessions: [
        sess({ categories: withRta, newTransactions: [candidate({ rowId: 'new-1' }), inflow] }),
      ],
      selectedRows: new Set([gid('s1', 'new-1'), gid('s1', 'new-2')]),
    });

    const outcome = await store().bulkSetCategorySelectedReview(
      'cat-rta',
      'Inflow: Ready to Assign'
    );

    expect(outcome.applied).toEqual([{ sessionId: 's1', rowId: 'new-2' }]);
    expect(outcome.skipped).toBe(1);
    expect(patches).toHaveLength(1);
  });

  it('undo restores each row to what it had', async () => {
    stubFetch();
    useSessionStore.setState({
      activeSessions: [
        sess({
          newTransactions: [
            candidate({ rowId: 'new-1' }),
            candidate({ rowId: 'new-2', categoryId: 'cat-fuel', categoryName: '🚗 Fuel' }),
          ],
        }),
      ],
      selectedRows: new Set([gid('s1', 'new-1'), gid('s1', 'new-2')]),
    });

    const outcome = await store().bulkSetCategorySelectedReview('cat-groceries', '🍎 Groceries');
    outcome.undo();

    expect(store().activeSessions[0]?.newTransactions.map((r) => r.categoryId)).toEqual([
      null,
      'cat-fuel',
    ]);
  });

  it('leaves a refused row out of what it reports, and keeps going', async () => {
    global.fetch = vi.fn(async (input: unknown) => {
      const refused = String(input).endsWith('/new-1');
      return {
        ok: !refused,
        status: refused ? 409 : 200,
        json: async () => (refused ? { error: 'nope' } : {}),
      } as unknown as Response;
    });
    useSessionStore.setState({
      activeSessions: [
        sess({ newTransactions: [candidate({ rowId: 'new-1' }), candidate({ rowId: 'new-2' })] }),
      ],
      selectedRows: new Set([gid('s1', 'new-1'), gid('s1', 'new-2')]),
    });

    const outcome = await store().bulkSetCategorySelectedReview('cat-groceries', '🍎 Groceries');

    expect(outcome.applied).toEqual([{ sessionId: 's1', rowId: 'new-2' }]);
    expect(store().activeSessions[0]?.newTransactions.map((r) => r.categoryId)).toEqual([
      null,
      'cat-groceries',
    ]);
  });
});

describe('bulkSetCategorySelected — single session', () => {
  it('sets the category on the selected rows of that session and keeps the selection', async () => {
    const patches = stubFetch();
    useSessionStore.setState({
      activeSession: sess({
        newTransactions: [candidate({ rowId: 'new-1' }), candidate({ rowId: 'new-2' })],
        pendingUpdates: [pending()],
      }),
      selectedRows: new Set(['new-1', 'upd-1']),
    });

    const outcome = await store().bulkSetCategorySelected('s1', 'cat-fuel', '🚗 Fuel');

    expect(outcome.applied).toEqual([
      { sessionId: 's1', rowId: 'new-1' },
      { sessionId: 's1', rowId: 'upd-1' },
    ]);
    expect(patches).toHaveLength(2);
    expect(rowsOf(store().activeSession!).map((r) => r.categoryId)).toEqual([
      'cat-fuel',
      null,
      'cat-fuel',
    ]);
    expect(store().selectedRows).toEqual(new Set(['new-1', 'upd-1']));
  });
});
