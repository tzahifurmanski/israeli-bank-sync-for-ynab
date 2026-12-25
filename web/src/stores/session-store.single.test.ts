// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useSessionStore, type SessionSummary, type AccountOption } from './session-store';
import {
  resetSessionStore,
  stubFetch,
  stubNoFetch,
  stubDeferredBulk,
} from './test-support/session-store';
import { candidateRow, pendingRow, session, sessionSummary } from '@sync/test-support';
import type { CategorySuggestion } from '@sync/types';
import { toast } from 'sonner';
import { STALE_ROW_MESSAGE } from '@sync/agent-proposal';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), dismiss: vi.fn(), error: vi.fn() } }));

/**
 * The single-session store actions that no other test file drives for real:
 * data fetching (`fetchSessions`/`fetchSession`/`fetchTransferAccounts`), the single-session
 * bulk actions, selection, filter/sort/search, notification, and `closeSessions`. This file
 * used to also cover the single-row `approveTransaction`/`skipTransaction`/`resetTransaction`
 * triad and the bulk `bulkApproveAutoCategorized`/`bulkSkipUncategorized` — all five had zero
 * wired callers and were deleted from the store.
 * `updateTransaction` itself (optimistic patch, revert-on-failure, the transfer-payee heal, and
 * the multi-account routing) is already exercised by `session-store.transfer-heal.test.ts` and
 * the "optimistic splitLines patch" / "updateTransaction routing" blocks in
 * `session-store.review.test.ts` — the one `updateTransaction` test kept HERE is the C4
 * approval-demotion pin, which drives the single-session `activeSession` slice through this
 * file's own fetch stub; `propagateCategoryToSiblings` is fully covered by
 * `session-store.propagation.test.ts`; the whole multi-account review slice
 * (`fetchSessionsForReview`, `getMergedTransactions`, `selectAllVisibleReview`,
 * `bulkApproveSelectedReview`, `bulkSkipSelectedReview`, `approveHighConfidenceReview`) is
 * covered by `session-store.review.test.ts` — none of that is repeated here.
 */

// ── Fixtures ──────────────────────────────────────────────────────────────────
// RESET / stubFetch moved to ./test-support/session-store — shared with the other three store
// test files (and use-category-propagation.test.ts).

beforeEach(() => resetSessionStore());
afterEach(() => vi.restoreAllMocks());

const store = () => useSessionStore.getState();

describe('review status Undo', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const rows = Array.from({ length: 20 }, (_, i) =>
      candidateRow({ rowId: String(i), categoryId: 'c1', categoryName: 'X' })
    );
    useSessionStore.setState({
      activeSession: session({ id: 's1', newTransactions: rows, pendingUpdates: [] }),
      selectedRows: new Set(rows.map((row) => row.rowId)),
    });
  });

  it.each([false, true])(
    'restores only untouched approvals (later memo edit: %s)',
    async (edit) => {
      const { settle } = stubDeferredBulk();
      const approval = store().bulkApproveSelected('s1');
      expect(toast.success).not.toHaveBeenCalled();
      expect(store().notification).toBeNull();
      settle({ ok: true });
      await approval;
      const action = vi.mocked(toast.success).mock.calls.at(-1)?.[1]?.action;
      expect(toast.success).toHaveBeenCalledTimes(1);
      expect(vi.mocked(toast.success).mock.calls.at(-1)?.[0]).toBe('Approved 20');
      expect(action).toMatchObject({ label: 'Undo' });
      if (edit) await store().updateTransaction('s1', '0', { memo: 'later' });
      const patches = stubFetch();
      await store().undoLastStatus();
      const count = edit ? 19 : 20;
      const rows = store().activeSession?.newTransactions ?? [];
      expect(rows.filter((row) => row.reviewStatus === 'pending')).toHaveLength(count);
      expect(patches).toHaveLength(count);
      expect(patches.every((p) => p.body.reviewStatus === 'pending')).toBe(true);
      if (edit) {
        expect(rows.find((r) => r.rowId === '0')).toMatchObject({
          memo: 'later',
          reviewStatus: 'approved',
        });
        expect(toast.success).toHaveBeenLastCalledWith('Restored 19, skipped 1 changed row');
      }
    }
  );

  it('restores an approved row from Ignore once, without recording the inverse as an action', async () => {
    const patches = stubFetch();
    await store().updateTransaction('s1', '0', { reviewStatus: 'approved' });
    await store().updateTransaction('s1', '0', { reviewStatus: 'skipped' });
    await store().undoLastStatus();
    await store().undoLastStatus();
    expect(patches.map((p) => p.body.reviewStatus)).toEqual(['approved', 'skipped', 'approved']);
  });

  it('restores a mixed selection without touching an already ignored row', async () => {
    useSessionStore.setState({
      activeSession: session({
        id: 's1',
        newTransactions: [
          candidateRow({ rowId: '0', reviewStatus: 'skipped' }),
          candidateRow({ rowId: '1', reviewStatus: 'approved', categoryId: 'c1' }),
        ],
        pendingUpdates: [pendingRow({ rowId: '2' })],
      }),
      selectedRows: new Set(['0', '1', '2']),
    });
    const patches = stubFetch();
    await store().bulkSkipSelected('s1');
    await store().undoLastStatus();
    expect(patches.slice(1).map((p) => [p.url, p.body.reviewStatus])).toEqual([
      ['/api/sessions/s1/transaction/1', 'approved'],
      ['/api/sessions/s1/transaction/2', 'pending'],
    ]);
  });

  it('counts a row the server says changed elsewhere as skipped, then shows the server copy', async () => {
    stubFetch();
    await store().bulkApproveSelected('s1');
    const loaded = store().activeSession;
    if (!loaded) throw new Error('Missing session');
    // Another tab added a memo to the first row; this screen has not loaded it.
    const fresh = {
      ...loaded,
      newTransactions: loaded.newTransactions.map((row) =>
        row.rowId === '0'
          ? { ...row, memo: 'elsewhere' }
          : { ...row, reviewStatus: 'pending' as const }
      ),
    };
    vi.mocked(global.fetch).mockImplementation(async (url, init) => {
      if (typeof url !== 'string') throw new Error('Unexpected request');
      if (init?.method !== 'PATCH') return new Response(JSON.stringify(fresh));
      return url.endsWith('/transaction/0')
        ? new Response(JSON.stringify({ error: STALE_ROW_MESSAGE }), { status: 409 })
        : new Response('{}');
    });
    await store().undoLastStatus();
    expect(toast.success).toHaveBeenLastCalledWith('Restored 19, skipped 1 changed row');
    expect(toast.error).not.toHaveBeenCalled();
    expect(store().notification).not.toMatch(/Couldn't save/);
    expect(store().activeSession).toEqual(fresh);
  });

  it('restores an unchanged row whose fields a reload put in another order', async () => {
    const patches = stubFetch();
    await store().bulkApproveSelected('s1');
    const loaded = store().activeSession;
    if (!loaded) throw new Error('Missing session');
    useSessionStore.setState({
      activeSession: {
        ...loaded,
        newTransactions: loaded.newTransactions.map(
          (row) => Object.fromEntries(Object.entries(row).reverse()) as typeof row
        ),
      },
    });
    await store().undoLastStatus();
    expect(patches).toHaveLength(21);
    expect(toast.success).toHaveBeenLastCalledWith('Restored 20');
  });

  it('does not change a finished session', async () => {
    stubFetch();
    await store().bulkSkipSelected('s1');
    const { activeSession } = store();
    if (!activeSession) throw new Error('Missing session');
    useSessionStore.setState({ activeSession: { ...activeSession, status: 'closed' } });
    const spy = stubNoFetch();
    await store().undoLastStatus();
    expect(spy).not.toHaveBeenCalled();
  });

  it('offers no Undo for a refused ignore', async () => {
    const { settle } = stubDeferredBulk();
    const ignore = store().bulkSkipSelected('s1');
    settle({ ok: false, status: 409 });
    await ignore;
    expect(toast.success).not.toHaveBeenCalled();
    expect(store().lastStatus).toBeNull();
  });

  it('reports only confirmed restores and keeps successful siblings when one PATCH fails', async () => {
    stubFetch();
    await store().bulkApproveSelected('s1');
    vi.mocked(global.fetch).mockResolvedValueOnce(new Response(null, { status: 500 }));
    await store().undoLastStatus();
    const rows = store().activeSession?.newTransactions ?? [];
    expect(rows.filter((row) => row.reviewStatus === 'pending')).toHaveLength(19);
    expect(toast.error).toHaveBeenCalledWith('Restored 19, 1 failed');
  });
});

// ── fetchSessions ─────────────────────────────────────────────────────────────

describe('fetchSessions', () => {
  it('loads the session list and clears loading/error', async () => {
    const summaries: SessionSummary[] = [
      sessionSummary({ id: 's1' }),
      sessionSummary({ id: 's2', provider: 'hapoalim' }),
    ];
    global.fetch = vi.fn(async (input: unknown) => {
      expect(String(input)).toBe('/api/sessions');
      return { ok: true, status: 200, json: async () => summaries } as unknown as Response;
    });

    await store().fetchSessions();

    expect(store().sessions).toEqual(summaries);
    expect(store().loading).toBe(false);
    expect(store().error).toBeNull();
  });

  it('on a non-ok response, sets the exact error message and leaves the previous list untouched', async () => {
    const stale = [sessionSummary({ id: 'stale' })];
    useSessionStore.setState({ sessions: stale });
    global.fetch = vi.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;

    await store().fetchSessions();

    expect(store().error).toMatch(/^Failed to fetch sessions: 500, reference [0-9a-f]{8}$/);
    expect(store().loading).toBe(false);
    expect(store().sessions).toEqual(stale);
  });
});

// ── fetchSession ──────────────────────────────────────────────────────────────

describe('fetchSession', () => {
  it('sets activeSession and clears any leftover activeSessions', async () => {
    const s1 = session({ id: 's1' });
    useSessionStore.setState({ activeSessions: [session({ id: 'leftover' })] });
    global.fetch = vi.fn(async (input: unknown) => {
      expect(String(input)).toBe('/api/sessions/s1');
      return { ok: true, status: 200, json: async () => s1 } as unknown as Response;
    });

    await store().fetchSession('s1');

    expect(store().activeSession).toEqual(s1);
    expect(store().activeSessions).toEqual([]);
    expect(store().loading).toBe(false);
  });

  it('on a non-ok response, sets the exact error message and leaves activeSession/activeSessions untouched', async () => {
    const prevActive = session({ id: 'prev' });
    const prevList = [session({ id: 'leftover' })];
    useSessionStore.setState({ activeSession: prevActive, activeSessions: prevList });
    global.fetch = vi.fn(async () => ({ ok: false, status: 404 })) as unknown as typeof fetch;

    await store().fetchSession('missing');

    expect(store().error).toMatch(/^Failed to fetch session: 404, reference [0-9a-f]{8}$/);
    expect(store().activeSession).toBe(prevActive);
    expect(store().activeSessions).toBe(prevList);
  });
});

// ── fetchTransferAccounts ─────────────────────────────────────────────────────

describe('fetchTransferAccounts', () => {
  const ACCOUNTS: AccountOption[] = [{ id: 'a1', name: 'Checking', transferPayeeId: 'tp-1' }];

  it('fetches once and caches — a second call makes no network request', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ACCOUNTS,
    })) as unknown as typeof fetch;
    global.fetch = fetchMock;

    await store().fetchTransferAccounts();
    expect(store().transferAccounts).toEqual(ACCOUNTS);

    await store().fetchTransferAccounts();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('degrades to an empty list with no global error on a non-ok response', async () => {
    global.fetch = vi.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;
    await store().fetchTransferAccounts();
    expect(store().transferAccounts).toEqual([]);
    expect(store().error).toBeNull();
    expect(store().notification).toMatch(
      /no transfer can be picked: 500, reference [0-9a-f]{8}\. Open the list again to retry\.$/
    );
  });

  it('degrades to an empty list with no global error when fetch throws', async () => {
    global.fetch = vi.fn(async () => {
      throw new Error('network down');
    });
    await store().fetchTransferAccounts();
    expect(store().transferAccounts).toEqual([]);
    expect(store().error).toBeNull();
    expect(store().notification).toBe(
      "Couldn't load your accounts, so no transfer can be picked. Open the list again to retry."
    );
  });

  it('ignores a non-array JSON body', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ not: 'an array' }),
    })) as unknown as typeof fetch;
    await store().fetchTransferAccounts();
    expect(store().transferAccounts).toEqual([]);
  });
});

// ── updateTransaction — approval demotion ──────────────────────────────

describe('updateTransaction — approval demotion', () => {
  // A patch that would leave an APPROVED row un-importable — here, clearing its
  // only categorization — also demotes it to `pending`, in the optimistic state AND in the
  // wire body, because the store runs every patch through the same `composeRowUpdate`
  // (heal → demote) the server applies authoritatively in `updateTransaction`
  // (web/src/lib/session-store.ts). Once the store applied the patch verbatim and the
  // row kept claiming `approved` while the footer counted it and the import dropped it.
  it("clearing an approved row's category via updateTransaction demotes it to pending — optimistic state and PATCH body agree", async () => {
    const patches = stubFetch();
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [
          candidateRow({
            rowId: 'new-1',
            categoryId: 'cat-1',
            categoryName: 'Groceries',
            reviewStatus: 'approved',
          }),
        ],
      }),
    });

    await store().updateTransaction('s1', 'new-1', { categoryId: null, categoryName: null });

    const row = store().activeSession!.newTransactions[0];
    expect(row?.categoryId).toBeNull();
    expect(row?.reviewStatus).toBe('pending');
    expect(patches[0]?.body).toEqual({
      categoryId: null,
      categoryName: null,
      reviewStatus: 'pending',
    });
  });
});

// ── updateTransaction — failure reporting ───────────────────────────────────

describe('updateTransaction — failure reporting', () => {
  it('a failed PATCH reverts the row and reports in the notification strip — never in error, which is the single-session page’s fatal screen', async () => {
    const original = session({
      newTransactions: [candidateRow({ rowId: 'new-1', memo: 'old' })],
    });
    useSessionStore.setState({ activeSession: original });
    global.fetch = vi.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;

    await store().updateTransaction('s1', 'new-1', { memo: 'x' });

    expect(store().activeSession!.newTransactions[0]?.memo).toBe('old');
    expect(store().notification).toMatch(/Failed to update transaction: 500/);
    expect(store().error).toBeNull();
  });
});

// ── bulkApproveCategorized ────────────────────────────────────────────────────

describe('bulkApproveCategorized', () => {
  it('pins a selection covering the whole table to the ids seen at the click', async () => {
    const patches = stubFetch();
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [candidateRow({ rowId: 'checked', categoryId: 'cat-groceries' })],
        pendingUpdates: [],
      }),
    });
    store().selectAllVisible();
    await store().bulkApproveCategorized('s1');
    expect(patches.map((patch) => patch.body)).toEqual([
      { action: 'approve-categorized', rowIds: ['checked'] },
    ]);
  });

  it('falls back to the visible rows when a filter hides every checked row', async () => {
    const patches = stubFetch<{ action: string; rowIds?: string[] }>();
    const visible = candidateRow({ rowId: 'shown', categoryId: 'c1' });
    const hidden = candidateRow({
      rowId: 'hidden',
      categoryId: 'c1',
      provider: { ...visible.provider, date: '2026-04-01' },
    });
    useSessionStore.setState({
      activeSession: session({ newTransactions: [visible, hidden] }),
      selectedRows: new Set(['hidden']),
    });
    store().setFilter({ to: '2026-03-31' });
    await store().bulkApproveCategorized('s1');
    expect(store().activeSession?.newTransactions.map((r) => r.reviewStatus)).toEqual([
      'approved',
      'pending',
    ]);
    expect(patches.map((p) => p.body)).toEqual([
      { action: 'approve-categorized', rowIds: ['shown'] },
    ]);
  });

  it('limits Approve All to the displayed dates on the server and in the table', async () => {
    const patches = stubFetch<{ action: string; rowIds?: string[] }>();
    const visible = candidateRow({ rowId: 'shown', categoryId: 'c1' });
    const hidden = candidateRow({
      rowId: 'hidden',
      categoryId: 'c1',
      provider: { ...visible.provider, date: '2026-04-01' },
    });
    useSessionStore.setState({ activeSession: session({ newTransactions: [visible, hidden] }) });
    store().setFilter({ to: '2026-03-31' });
    await store().bulkApproveCategorized('s1');
    expect(store().activeSession?.newTransactions.map((r) => r.reviewStatus)).toEqual([
      'approved',
      'pending',
    ]);
    expect(patches.map((p) => p.body)).toEqual([
      { action: 'approve-categorized', rowIds: ['shown'] },
    ]);
  });

  // Negative check (a): the ONLY approvable row in this fixture carries a medium-confidence
  // `session_learned` suggestion. `bulkApproveCategorized` uses `rowIsApprovable` (categoryId
  // presence only — confidence-blind), not `isAutoApprovable` (which requires
  // confidence:'high' + source:'payee_history'). If the predicate were swapped for one that
  // excludes medium confidence, this row — the only candidate — would stay pending and this
  // assertion would go red.
  it('sweeps a pending row with a medium-confidence session_learned suggestion (documented predicate: pending && rowIsApprovable)', async () => {
    const patches = stubFetch<{ action: string; rowIds?: string[] }>();
    const mediumSuggestion: CategorySuggestion = {
      categoryId: 'cat-groceries',
      categoryName: '🍎 Groceries',
      source: 'session_learned',
      confidence: 'medium',
      reason: 'Same payee as "Bee Drugstore", categorized earlier in this review',
    };
    const mediumRow = candidateRow({
      rowId: 'new-1',
      categoryId: 'cat-groceries',
      categoryName: '🍎 Groceries',
      categorySuggestion: mediumSuggestion,
    });
    useSessionStore.setState({ activeSession: session({ newTransactions: [mediumRow] }) });

    await store().bulkApproveCategorized('s1');

    expect(store().activeSession!.newTransactions[0]?.reviewStatus).toBe('approved');
    expect(patches).toEqual([
      {
        url: '/api/sessions/s1/transaction/bulk',
        body: { action: 'approve-categorized' },
      },
    ]);
  });

  it('leaves an uncategorized pending row alone', async () => {
    stubFetch<{ action: string; rowIds?: string[] }>();
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [candidateRow({ rowId: 'new-1', categoryId: null })],
      }),
    });

    await store().bulkApproveCategorized('s1');

    expect(store().activeSession!.newTransactions[0]?.reviewStatus).toBe('pending');
  });

  it('leaves an already-approved or already-skipped row untouched', async () => {
    stubFetch<{ action: string; rowIds?: string[] }>();
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [
          candidateRow({ rowId: 'new-1', categoryId: 'c1', reviewStatus: 'skipped' }),
        ],
      }),
    });

    await store().bulkApproveCategorized('s1');

    expect(store().activeSession!.newTransactions[0]?.reviewStatus).toBe('skipped');
  });

  it('no-ops when there is no active session', async () => {
    const fetchSpy = stubNoFetch();
    await store().bulkApproveCategorized('s1');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // The bulk actions' revert path fires on EITHER a rejected fetch promise (network-level
  // exception) OR a non-ok HTTP response — both are a failure, row-scoped:
  it('reverts the optimistic update when fetch itself rejects (network error), the same as a non-ok response', async () => {
    const original = session({
      newTransactions: [candidateRow({ rowId: 'new-1', categoryId: 'c1' })],
    });
    useSessionStore.setState({ activeSession: original });
    global.fetch = vi.fn(async () => {
      throw new Error('network down');
    });

    const p = store().bulkApproveCategorized('s1');
    expect(store().activeSession!.newTransactions[0]?.reviewStatus).toBe('approved'); // optimistic
    await p;
    expect(store().activeSession!.newTransactions[0]?.reviewStatus).toBe('pending'); // reverted
  });

  // A non-OK response is a failure exactly like a rejected fetch — the rows this call
  // flipped go back to the status each had, and the notification strip says so. Before:
  // `.catch()` never inspected `res.ok`, so a 4xx/5xx left the optimistic approval in place
  // forever (this test used to PIN that as "KNOWN BUG").
  it('a non-OK response reverts the rows it flipped and reports it in the notification strip', async () => {
    const original = session({
      newTransactions: [candidateRow({ rowId: 'new-1', categoryId: 'c1' })],
    });
    useSessionStore.setState({ activeSession: original });
    global.fetch = vi.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;

    await store().bulkApproveCategorized('s1');

    expect(store().activeSession!.newTransactions[0]?.reviewStatus).toBe('pending');
    expect(store().notification).toMatch(/failed: 500/);
    expect(store().error).toBeNull(); // never the fatal single-session "Failed to load session"
  });

  it('a failed bulk does not clobber a single-row edit that landed while the PATCH was in flight (row-scoped revert against live state)', async () => {
    const { settle } = stubDeferredBulk();
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [
          candidateRow({ rowId: 'new-1', categoryId: 'c1' }),
          candidateRow({ rowId: 'new-2', categoryId: 'c1', payeeName: 'Old' }),
        ],
      }),
    });

    const bulk = store().bulkApproveCategorized('s1');
    // Both rows are optimistically approved; the user renames the second one meanwhile.
    await store().updateTransaction('s1', 'new-2', { payeeName: 'Renamed' });
    settle({ ok: false, status: 500 });
    await bulk;

    const rows = store().activeSession!.newTransactions;
    expect(rows[0]?.reviewStatus).toBe('pending'); // reverted
    expect(rows[1]?.reviewStatus).toBe('pending'); // reverted — only the status it had
    expect(rows[1]?.payeeName).toBe('Renamed'); // the edit survives; a snapshot restore lost it
  });
});

// ── bulkApproveSelected / bulkSkipSelected (single-session, selection-scoped) ─

describe('bulkApproveSelected', () => {
  it('approves only the selected + approvable rows; an unselected row is untouched', async () => {
    const patches = stubFetch<{ action: string; rowIds?: string[] }>();
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [
          candidateRow({ rowId: 'new-1', categoryId: 'c1', categoryName: 'X' }),
          candidateRow({ rowId: 'new-2', categoryId: 'c1', categoryName: 'X' }),
        ],
      }),
      selectedRows: new Set(['new-1']),
    });

    await store().bulkApproveSelected('s1');

    const rows = store().activeSession!.newTransactions;
    expect(rows.find((r) => r.rowId === 'new-1')!.reviewStatus).toBe('approved');
    expect(rows.find((r) => r.rowId === 'new-2')!.reviewStatus).toBe('pending'); // unselected
    expect(store().selectedRows.size).toBe(0);
    expect(patches).toEqual([
      {
        url: '/api/sessions/s1/transaction/bulk',
        body: { action: 'approve-selected', rowIds: ['new-1'] },
      },
    ]);
  });

  it('reports a combined "approved N, skipped M not ready" notification', async () => {
    stubFetch<{ action: string; rowIds?: string[] }>();
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [
          candidateRow({ rowId: 'new-1', categoryId: 'c1', categoryName: 'X' }),
          candidateRow({ rowId: 'new-2', categoryId: null }),
        ],
      }),
      selectedRows: new Set(['new-1', 'new-2']),
    });

    await store().bulkApproveSelected('s1');

    expect(store().notification).toBe(
      'Approved 1, skipped 1 not ready (no category or incomplete split)'
    );
  });

  it('no-ops when nothing is selected', async () => {
    const fetchSpy = stubNoFetch();
    useSessionStore.setState({
      activeSession: session({ newTransactions: [candidateRow()] }),
      selectedRows: new Set(),
    });

    await store().bulkApproveSelected('s1');

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a 403 reverts the selected rows; its failure text survives the 4 s summary timer but clears on its own 8 s timer', async () => {
    vi.useFakeTimers();
    try {
      global.fetch = vi.fn(async () => ({ ok: false, status: 403 })) as unknown as typeof fetch;
      useSessionStore.setState({
        activeSession: session({
          newTransactions: [candidateRow({ rowId: 'new-1', categoryId: 'c1' })],
        }),
        selectedRows: new Set(['new-1']),
      });

      await store().bulkApproveSelected('s1');
      expect(store().activeSession!.newTransactions[0]?.reviewStatus).toBe('pending');
      expect(store().notification).toMatch(/failed: 403/);

      await vi.advanceTimersByTimeAsync(4000); // the "Approved 1" auto-clear fires now
      expect(store().notification).toMatch(/failed: 403/); // …and must not clear the failure

      await vi.advanceTimersByTimeAsync(4000); // the failure's own 8 s timer fires now
      expect(store().notification).toBeNull(); // …but it is not permanent either
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('bulkSkipSelected', () => {
  it('skips only the selected rows regardless of approvability; unselected rows are untouched', async () => {
    const patches = stubFetch<{ action: string; rowIds?: string[] }>();
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [candidateRow({ rowId: 'new-1' }), candidateRow({ rowId: 'new-2' })],
      }),
      selectedRows: new Set(['new-1']),
    });

    await store().bulkSkipSelected('s1');

    const rows = store().activeSession!.newTransactions;
    expect(rows.find((r) => r.rowId === 'new-1')!.reviewStatus).toBe('skipped');
    expect(rows.find((r) => r.rowId === 'new-2')!.reviewStatus).toBe('pending');
    expect(store().selectedRows.size).toBe(0);
    expect(patches).toEqual([
      {
        url: '/api/sessions/s1/transaction/bulk',
        body: { action: 'skip-selected', rowIds: ['new-1'] },
      },
    ]);
  });

  it('no-ops when nothing is selected', async () => {
    const fetchSpy = stubNoFetch();
    useSessionStore.setState({
      activeSession: session({ newTransactions: [candidateRow()] }),
      selectedRows: new Set(),
    });

    await store().bulkSkipSelected('s1');

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ── toggleRowSelection / selectAllVisible / clearSelection ───────────────────

describe('toggleRowSelection', () => {
  it('adds an unselected row id, then removes it on a second toggle', () => {
    store().toggleRowSelection('new-1');
    expect(store().selectedRows).toEqual(new Set(['new-1']));
    store().toggleRowSelection('new-1');
    expect(store().selectedRows).toEqual(new Set());
  });
});

describe('selectAllVisible', () => {
  it('selects every visible (new + pending) row, then deselects all on a second call', () => {
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [candidateRow({ rowId: 'new-1' })],
        pendingUpdates: [pendingRow({ rowId: 'upd-1' })],
      }),
    });

    store().selectAllVisible();
    expect(store().selectedRows).toEqual(new Set(['new-1', 'upd-1']));

    store().selectAllVisible();
    expect(store().selectedRows.size).toBe(0);
  });

  it('only selects rows visible under the active filter', () => {
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [
          candidateRow({ rowId: 'new-1', reviewStatus: 'approved' }),
          candidateRow({ rowId: 'new-2' }),
        ],
      }),
      filter: { tab: 'approved', type: 'all' },
    });

    store().selectAllVisible();

    expect(store().selectedRows).toEqual(new Set(['new-1']));
  });
});

describe('clearSelection', () => {
  it('empties the selection regardless of prior content', () => {
    useSessionStore.setState({ selectedRows: new Set(['new-1', 'new-2']) });
    store().clearSelection();
    expect(store().selectedRows.size).toBe(0);
  });
});

// ── clearNotification ─────────────────────────────────────────────────────────

describe('clearNotification', () => {
  it('clears a set notification', () => {
    useSessionStore.setState({ notification: 'Approved 3' });
    store().clearNotification();
    expect(store().notification).toBeNull();
  });
});

// ── setFilter / setSort / setSearch + getFilteredTransactions ────────────────

describe('getFilteredTransactions — no active session', () => {
  it('returns empty arrays', () => {
    expect(store().getFilteredTransactions()).toEqual({ newTransactions: [], pendingUpdates: [] });
  });
});

describe('getFilteredTransactions — tab predicate', () => {
  const rowNoCategory = candidateRow({ rowId: 'new-1', categoryId: null });
  const rowHighConfidence = candidateRow({
    rowId: 'new-2',
    categoryId: 'c1',
    categoryName: 'X',
    categorySuggestion: {
      categoryId: 'c1',
      categoryName: 'X',
      source: 'payee_history',
      confidence: 'high',
      reason: '',
    },
  });
  const rowMediumConfidence = candidateRow({
    rowId: 'new-3',
    categoryId: 'c1',
    categoryName: 'X',
    categorySuggestion: {
      categoryId: 'c1',
      categoryName: 'X',
      source: 'rule',
      confidence: 'medium',
      reason: '',
    },
  });
  const rowApproved = candidateRow({
    rowId: 'new-4',
    categoryId: 'c1',
    categoryName: 'X',
    reviewStatus: 'approved',
  });
  const rowSkipped = candidateRow({ rowId: 'new-5', reviewStatus: 'skipped' });

  beforeEach(() => {
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [
          rowNoCategory,
          rowHighConfidence,
          rowMediumConfidence,
          rowApproved,
          rowSkipped,
        ],
      }),
    });
  });

  it.each([
    ['all' as const, ['new-1', 'new-2', 'new-3', 'new-4', 'new-5']],
    ['new' as const, ['new-1']],
    ['pending' as const, ['new-1', 'new-2', 'new-3']],
    ['needs-review' as const, ['new-1', 'new-3']],
    ['approved' as const, ['new-4']],
  ])('tab=%s', (tab, expectedIds) => {
    store().setFilter({ tab });
    expect(
      store()
        .getFilteredTransactions()
        .newTransactions.map((r) => r.rowId)
    ).toEqual(expectedIds);
  });
});

describe('getFilteredTransactions — type filter', () => {
  it('type=new drops pendingUpdates; type=update drops newTransactions', () => {
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [candidateRow({ rowId: 'new-1' })],
        pendingUpdates: [pendingRow({ rowId: 'upd-1' })],
      }),
    });

    store().setFilter({ type: 'new' });
    const newOnly = store().getFilteredTransactions();
    expect(newOnly.newTransactions.map((r) => r.rowId)).toEqual(['new-1']);
    expect(newOnly.pendingUpdates).toEqual([]);

    store().setFilter({ type: 'update' });
    const updateOnly = store().getFilteredTransactions();
    expect(updateOnly.newTransactions).toEqual([]);
    expect(updateOnly.pendingUpdates.map((r) => r.rowId)).toEqual(['upd-1']);
  });
});

describe('getFilteredTransactions — search', () => {
  const byPayee = candidateRow({ rowId: 'new-1', payeeName: 'Super-Pharm' });
  const byDescription = candidateRow({
    rowId: 'new-2',
    payeeName: 'X',
    provider: { date: '2026-02-01', amount: -10, description: 'שופרסל דיל', type: 'normal' },
  });
  const byCategory = candidateRow({ rowId: 'new-3', payeeName: 'Y', categoryName: 'Groceries' });
  const byMemo = candidateRow({
    rowId: 'new-4',
    payeeName: 'Z',
    provider: {
      date: '2026-02-01',
      amount: -10,
      description: 'X',
      memo: 'birthday gift',
      type: 'normal',
    },
  });
  const noMatch = candidateRow({ rowId: 'new-5', payeeName: 'Nope' });

  beforeEach(() => {
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [byPayee, byDescription, byCategory, byMemo, noMatch],
      }),
    });
  });

  it.each([
    ['super', ['new-1']], // payee, case-insensitive
    ['שופרסל', ['new-2']], // description, Hebrew-safe
    ['groceries', ['new-3']], // category name
    ['BIRTHDAY', ['new-4']], // provider.memo, case-insensitive
  ])('search=%j matches %j', (term, expectedIds) => {
    store().setSearch(term);
    expect(
      store()
        .getFilteredTransactions()
        .newTransactions.map((r) => r.rowId)
    ).toEqual(expectedIds);
  });

  it('an empty/whitespace search matches everything', () => {
    store().setSearch('   ');
    expect(
      store()
        .getFilteredTransactions()
        .newTransactions.map((r) => r.rowId)
    ).toEqual(['new-1', 'new-2', 'new-3', 'new-4', 'new-5']);
  });
});

describe('getFilteredTransactions — sort', () => {
  // Each field below produces a DISTINCT permutation of [r1, r2, r3] on its own (see the
  // per-field derivations in the comments), so a comparator bug that reads the wrong field
  // cannot pass by accident.
  const R1 = candidateRow({
    rowId: 'r1',
    provider: { date: '2026-01-10', amount: -50, description: 'X', type: 'normal' },
    payeeName: 'Zeta',
    reviewStatus: 'pending',
  });
  const R2 = candidateRow({
    rowId: 'r2',
    provider: { date: '2026-01-05', amount: -5, description: 'X', type: 'normal' },
    payeeName: 'Alpha',
    reviewStatus: 'skipped',
  });
  const R3 = candidateRow({
    rowId: 'r3',
    provider: { date: '2026-01-20', amount: -25, description: 'X', type: 'normal' },
    payeeName: 'Mango',
    reviewStatus: 'approved',
    categoryId: 'c1',
    categoryName: 'X',
  });

  beforeEach(() => {
    useSessionStore.setState({ activeSession: session({ newTransactions: [R1, R2, R3] }) });
  });

  it.each([
    // date: r2(01-05) < r1(01-10) < r3(01-20)
    [{ field: 'date' as const, direction: 'asc' as const }, ['r2', 'r1', 'r3']],
    [{ field: 'date' as const, direction: 'desc' as const }, ['r3', 'r1', 'r2']],
    // amount: r1(-50) < r3(-25) < r2(-5)
    [{ field: 'amount' as const, direction: 'asc' as const }, ['r1', 'r3', 'r2']],
    [{ field: 'amount' as const, direction: 'desc' as const }, ['r2', 'r3', 'r1']],
    // payee: Alpha(r2) < Mango(r3) < Zeta(r1)
    [{ field: 'payee' as const, direction: 'asc' as const }, ['r2', 'r3', 'r1']],
    [{ field: 'payee' as const, direction: 'desc' as const }, ['r1', 'r3', 'r2']],
    // status: approved(r3) < pending(r1) < skipped(r2)
    [{ field: 'status' as const, direction: 'asc' as const }, ['r3', 'r1', 'r2']],
    [{ field: 'status' as const, direction: 'desc' as const }, ['r2', 'r1', 'r3']],
  ])('sort=%j', (sort, expected) => {
    store().setSort(sort);
    expect(
      store()
        .getFilteredTransactions()
        .newTransactions.map((r) => r.rowId)
    ).toEqual(expected);
  });
});

// ── closeSessions ─────────────────────────────────────────────────────────────

describe('closeSessions', () => {
  it('POSTs /close for each session id, in order', async () => {
    const calls: Array<{ url: string; method: string | undefined }> = [];
    global.fetch = vi.fn(async (input: unknown, init?: { method?: string }) => {
      calls.push({ url: String(input), method: init?.method });
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    });

    await store().closeSessions(['s1', 's2', 's3']);

    expect(calls).toEqual([
      { url: '/api/sessions/s1/close', method: 'POST' },
      { url: '/api/sessions/s2/close', method: 'POST' },
      { url: '/api/sessions/s3/close', method: 'POST' },
    ]);
  });

  // A failure no longer throws and stops the loop. The cross-account import closes its
  // leftover sessions on the way to the dashboard, where a thrown failure was swallowed whole;
  // now every session is tried and each failure comes back named, for the caller to show.
  it("tries every session and names each one that failed, with the server's text", async () => {
    useSessionStore.setState({
      activeSessions: [session({ id: 's2', ynabAccountName: 'Visa - 7102' })],
    });
    const calls: string[] = [];
    global.fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/s2/') || url.includes('/s3/')) {
        return {
          ok: false,
          status: 500,
          json: async () => ({ error: 'Failed to close session' }),
        } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    });

    const outcome = await store().closeSessions(['s1', 's2', 's3']);

    expect(calls).toEqual([
      '/api/sessions/s1/close',
      '/api/sessions/s2/close',
      '/api/sessions/s3/close',
    ]);
    expect(outcome.failed).toEqual([
      {
        sessionId: 's2',
        accountName: 'Visa - 7102',
        message: expect.stringMatching(
          /^Failed to close session, reference [0-9a-f]{8}$/
        ) as string,
      },
      // Not loaded on this screen: named by its id.
      {
        sessionId: 's3',
        accountName: 's3',
        message: expect.stringMatching(
          /^Failed to close session, reference [0-9a-f]{8}$/
        ) as string,
      },
    ]);
  });

  it('reports a request that got no answer as a failure, never a throw', async () => {
    global.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });

    expect((await store().closeSessions(['s1'])).failed).toEqual([
      { sessionId: 's1', accountName: 's1', message: 'Failed to fetch' },
    ]);
  });

  it('falls back to "Failed to finish review: <status>" when the error body has no `error` field', async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({}),
    })) as unknown as typeof fetch;

    expect((await store().closeSessions(['s1'])).failed[0]?.message).toMatch(
      /^Failed to finish review: 500, reference [0-9a-f]{8}$/
    );
  });

  it('falls back to the same message when the error body is not valid JSON', async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => {
        throw new Error('bad json');
      },
    })) as unknown as typeof fetch;

    expect((await store().closeSessions(['s1'])).failed[0]?.message).toMatch(
      /^Failed to finish review: 500, reference [0-9a-f]{8}$/
    );
  });

  it("resolves with every close's store notices, in order (DECISIONS #134)", async () => {
    const setAside = {
      store: 'ledger',
      kind: 'set-aside',
      keptPath: 'data/backups/sync-decisions.set-aside-x.json',
    };
    global.fetch = vi.fn(async (input: unknown) => ({
      ok: true,
      status: 200,
      json: async () =>
        String(input).includes('/s1/')
          ? { status: 'closed', recorded: 1, captureFailed: false, storeNotices: [setAside] }
          : { status: 'closed', recorded: 0, captureFailed: false },
    })) as unknown as typeof fetch;

    expect(await store().closeSessions(['s1', 's2'])).toEqual({
      storeNotices: [setAside],
      failed: [],
    });
  });
});

// ── restoreIgnoredRow (Un-ignore) ─────────────────────────────────────────────

describe('restoreIgnoredRow', () => {
  const withIgnored = () =>
    session({
      id: 's1',
      newTransactions: [candidateRow({ rowId: 'new-1' })],
      stats: { totalFetched: 2, matched: 0, pendingMatches: 0, new: 1, skipped: 0, ignored: 1 },
      ignoredRows: [
        { side: 'new', row: candidateRow({ rowId: 'new-2', reviewStatus: 'skipped' }) },
      ],
    });

  it('POSTs the restore and moves the row back into review on the single-session screen', async () => {
    useSessionStore.setState({ activeSession: withIgnored() });
    const fetchMock = vi.fn(async (_input: unknown, _init?: unknown) => ({
      ok: true,
      status: 200,
      json: async () => ({ rowId: 'new-2', side: 'new' }),
    }));
    global.fetch = fetchMock as unknown as typeof fetch;

    await store().restoreIgnoredRow('s1', 'new-2');

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/sessions/s1/ignored/new-2/restore');
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'POST' });
    const active = store().activeSession!;
    expect(active.newTransactions.map((r) => [r.rowId, r.reviewStatus])).toEqual([
      ['new-1', 'pending'],
      ['new-2', 'pending'],
    ]);
    expect(active.ignoredRows).toEqual([]);
  });

  it('applies to the matching session on the multi-account review screen', async () => {
    useSessionStore.setState({ activeSessions: [session({ id: 's0' }), withIgnored()] });
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({}),
    })) as unknown as typeof fetch;

    await store().restoreIgnoredRow('s1', 'new-2');

    expect(store().activeSessions[1]?.newTransactions).toHaveLength(2);
    expect(store().activeSessions[0]?.newTransactions).toHaveLength(0);
  });

  it('on failure leaves the row ignored and says why in the notification strip', async () => {
    useSessionStore.setState({ activeSession: withIgnored() });
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Failed to restore the ignored row' }),
    })) as unknown as typeof fetch;

    await store().restoreIgnoredRow('s1', 'new-2');

    expect(store().activeSession!.ignoredRows).toHaveLength(1);
    expect(store().notification).toMatch(/Failed to restore the ignored row/);
    expect(store().error).toBeNull();
  });

  it('in a finished session, drops the row from the ignored list without reviving it, and says what happens next', async () => {
    useSessionStore.setState({ activeSession: { ...withIgnored(), status: 'closed' } });
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ rowId: 'new-2', side: 'new', inReview: false }),
    })) as unknown as typeof fetch;

    await store().restoreIgnoredRow('s1', 'new-2');

    const active = store().activeSession!;
    expect(active.newTransactions.map((r) => r.rowId)).toEqual(['new-1']);
    expect(active.ignoredRows).toEqual([]);
    expect(store().notification).toBe(
      'Un-ignored. This review is finished, so the next sync offers the row again.'
    );
  });
});

// ── fetchPreferences & setDetailsInMemo ──────────────────────────────────────

describe('fetchPreferences', () => {
  it('loads detailsInMemo when GET /api/preferences succeeds', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ detailsInMemo: true }),
    })) as unknown as typeof fetch;

    await store().fetchPreferences();

    expect(store().detailsInMemo).toBe(true);
    expect(store().notification).toBeNull();
  });

  it('notifies when GET /api/preferences returns non-ok', async () => {
    global.fetch = vi.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;

    await store().fetchPreferences();

    expect(store().detailsInMemo).toBe(false);
    expect(store().notification).toContain('Could not load memo preference');
  });

  it('notifies when GET /api/preferences rejects', async () => {
    global.fetch = vi.fn(async () => {
      throw new Error('network down');
    });

    await store().fetchPreferences();

    expect(store().detailsInMemo).toBe(false);
    expect(store().notification).toBe('Could not load memo preference (network down)');
  });
});

describe('setDetailsInMemo', () => {
  it('updates detailsInMemo optimistically and keeps it when PATCH succeeds', async () => {
    global.fetch = vi.fn(async () => ({ ok: true, status: 200 })) as unknown as typeof fetch;

    await store().setDetailsInMemo(true);

    expect(store().detailsInMemo).toBe(true);
    expect(store().notification).toBeNull();
  });

  it('reverts detailsInMemo and names the log reference when PATCH fails', async () => {
    global.fetch = vi.fn(async () => new Response('{}', { status: 500 }));

    await store().setDetailsInMemo(true);

    expect(store().detailsInMemo).toBe(false);
    expect(store().notification).toMatch(
      /^Could not save memo preference: 500, reference [0-9a-f]+$/
    );
  });

  it("reverts detailsInMemo and shows the server's words when PATCH is refused", async () => {
    global.fetch = vi.fn(async () =>
      Response.json({ error: 'detailsInMemo must be true or false' }, { status: 400 })
    );

    await store().setDetailsInMemo(true);

    expect(store().detailsInMemo).toBe(false);
    expect(store().notification).toBe('detailsInMemo must be true or false');
  });

  it('reverts detailsInMemo and includes the error message when PATCH rejects', async () => {
    global.fetch = vi.fn(async () => {
      throw new Error('network down');
    });

    await store().setDetailsInMemo(true);

    expect(store().detailsInMemo).toBe(false);
    expect(store().notification).toBe('Could not save memo preference (network down)');
  });
});

// ── updateTransaction — write order ─────────────────────────────────────────

describe('updateTransaction — write order', () => {
  // The server judges each PATCH against the row as it stands: an approval that overtakes the
  // category it depends on is demoted to `pending`, while the screen keeps saying approved.
  it('sends an approval only after the category save of the same row has answered', async () => {
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [candidateRow({ rowId: 'new-1' }), candidateRow({ rowId: 'new-2' })],
      }),
    });
    const sent: string[] = [];
    const answers: Array<() => void> = [];
    global.fetch = vi.fn((input: unknown, init?: { body?: string }) => {
      sent.push(`${String(input).split('/').at(-1)} ${init?.body}`);
      return new Promise<Response>((resolve) => {
        answers.push(() => resolve({ ok: true, status: 200 } as Response));
      });
    }) as unknown as typeof fetch;

    const category = store().updateTransaction('s1', 'new-1', {
      categoryId: 'cat-1',
      categoryName: 'Groceries',
    });
    const approval = store().updateTransaction('s1', 'new-1', { reviewStatus: 'approved' });
    const other = store().updateTransaction('s1', 'new-2', { memo: 'x' });

    // The screen is optimistic and another row does not wait.
    expect(store().activeSession!.newTransactions[0]?.reviewStatus).toBe('approved');
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map((s) => s.split(' ')[0])).toEqual(['new-1', 'new-2']);
    expect(sent[0]).toContain('cat-1');

    answers[0]!();
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2]).toBe('new-1 {"reviewStatus":"approved"}');

    answers[1]!();
    answers[2]!();
    await expect(Promise.all([category, approval, other])).resolves.toEqual([true, true, true]);
  });
});

describe('resolvedPayeeName on optimistic payee edit', () => {
  it('sets resolvedPayeeName on both newTransactions and pendingUpdates when payeeName is edited', async () => {
    const newTx = candidateRow({
      rowId: 'new-1',
      payeeName: 'Payee A',
      payeeAutoResolved: true,
      payeeSource: 'rule',
    });
    const pendingTx = pendingRow({
      rowId: 'pend-1',
      payeeName: 'Payee A',
      payeeAutoResolved: true,
      payeeSource: 'rule',
    });
    useSessionStore.setState({
      activeSession: session({
        id: 's1',
        newTransactions: [newTx],
        pendingUpdates: [pendingTx],
      }),
    });
    stubFetch();

    await store().updateTransaction('s1', 'new-1', { payeeName: 'Payee B' });
    await store().updateTransaction('s1', 'pend-1', { payeeName: 'Payee B' });

    const updatedNew = store().activeSession?.newTransactions.find((r) => r.rowId === 'new-1');
    const updatedPend = store().activeSession?.pendingUpdates.find((r) => r.rowId === 'pend-1');
    expect(updatedNew?.resolvedPayeeName).toBe('Payee A');
    expect(updatedPend?.resolvedPayeeName).toBe('Payee A');
  });
});
