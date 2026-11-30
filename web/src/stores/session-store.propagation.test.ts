// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useSessionStore } from './session-store';
import { resetSessionStore, stubFetch } from './test-support/session-store';
import { candidateRow, pendingRow, session } from '@sync/test-support';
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
