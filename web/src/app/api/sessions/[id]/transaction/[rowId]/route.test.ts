import { logCapture } from '@/lib/test-support/log-capture';
import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  session as makeSession,
  shopCandidateRow as newRow,
  pendPendingRow as pendingRow,
  policyCategories,
  RTA_ID,
  RTA_NAME,
} from '@sync/test-support';
import type {
  SyncSession,
  SyncSessionCandidate,
  SyncSessionPendingUpdate,
  SplitLine,
  RowUpdate,
} from '@sync/types';
import { ApiError } from '@/lib/api-errors';
import { updateTransaction } from '@/lib/session-store';

// Mock the I/O boundary this route talks to. `updateTransaction` stands in for the real store's
// lock + disk: it runs the REAL `applyRowPatch` (the same validate-then-apply the real store
// runs inside its lock) against the in-memory session and returns it, so the route's 4xx
// mapping and its post-update read-back are exercised without touching disk. The real-store
// behaviour (file bytes, the lock) is covered by `route.immutable.test.ts`.
const mocks = vi.hoisted(() => ({
  session: null as SyncSession | null,
  // Set by a test that needs `updateTransaction` to reject with a specific error instead of
  // running its normal apply-then-persist logic (proving the route's catch-all maps
  // both a typed `ApiError` and an arbitrary raw error correctly).
  throwOnUpdate: undefined as Error | undefined,
}));

vi.mock('@/lib/session-store', async () => {
  const { applyRowPatch } = await import('@/lib/row-patch');
  return {
    updateTransaction: vi.fn(async (_id: string, rowId: string, updates: RowUpdate) => {
      if (!mocks.session) throw new Error('ENOENT: no such file');
      if (mocks.throwOnUpdate) throw mocks.throwOnUpdate;
      applyRowPatch(mocks.session, rowId, updates);
      return mocks.session;
    }),
  };
});

import { PATCH } from './route';

function callPatch(body: unknown, id = 's1', rowId = 'new-1') {
  return PATCH(
    routeRequest(`/api/sessions/${id}/transaction/${rowId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id, rowId }) }
  );
}

beforeEach(() => {
  mocks.session = null;
  mocks.throwOnUpdate = undefined;
});

describe('PATCH /api/sessions/[id]/transaction/[rowId] — split validation', () => {
  it('400s on an unbalanced split', async () => {
    mocks.session = makeSession({ newTransactions: [newRow({ rowId: 'new-1' })] }); // total -100000
    const lines: SplitLine[] = [
      { lineId: 'sl-1', amount: -30000, categoryId: 'cat-1', categoryName: 'A', memo: null },
      { lineId: 'sl-2', amount: -30000, categoryId: 'cat-2', categoryName: 'B', memo: null },
    ];

    const res = await callPatch({ splitLines: lines });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { problems: Array<{ kind: string }> };
    expect(body.problems.some((p) => p.kind === 'unbalanced')).toBe(true);
  });

  it('400s on a split line with no category', async () => {
    mocks.session = makeSession({ newTransactions: [newRow({ rowId: 'new-1' })] }); // total -100000
    const lines: SplitLine[] = [
      { lineId: 'sl-1', amount: -60000, categoryId: null, categoryName: null, memo: null },
      { lineId: 'sl-2', amount: -40000, categoryId: 'cat-2', categoryName: 'B', memo: null },
    ];

    const res = await callPatch({ splitLines: lines });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { problems: Array<{ kind: string }> };
    expect(body.problems.some((p) => p.kind === 'missing_category')).toBe(true);
  });

  it('200s and persists a valid, balanced splitLines patch on a PENDING row (conversion now supported)', async () => {
    mocks.session = makeSession({
      pendingUpdates: [pendingRow({ rowId: 'upd-1' })],
    }); // ynab total -88000
    // Validated against the EXISTING YNAB amount (-88000), NOT the bank/provider amount
    // (-88, i.e. -88000 too here, but see the mismatched-total test below for the case where
    // they differ) — see `expectedTotalMilliunits`.
    const lines: SplitLine[] = [
      { lineId: 'sl-1', amount: -50000, categoryId: 'cat-1', categoryName: 'A', memo: null },
      { lineId: 'sl-2', amount: -38000, categoryId: 'cat-2', categoryName: 'B', memo: null },
    ];

    const res = await callPatch({ splitLines: lines }, 's1', 'upd-1');

    expect(res.status).toBe(200);
    const body = (await res.json()) as SyncSessionPendingUpdate;
    expect(body.splitLines).toEqual(lines);
  });

  it('400s on an unbalanced splitLines patch for a PENDING row — validated against the YNAB amount, not the bank amount', async () => {
    mocks.session = makeSession({
      pendingUpdates: [
        pendingRow({
          rowId: 'upd-1',
          provider: { date: '2026-06-12', amount: -187.36, description: 'Pend', type: 'normal' },
          ynabTransaction: {
            id: 'y1',
            date: '2026-06-12',
            amount: -191330, // the REAL existing YNAB amount — differs from the bank amount
            payee_name: null,
            memo: null,
            import_id: null,
          },
        }),
      ],
    });
    // Balances against the BANK amount (-187360) but NOT the YNAB amount (-191330) — must
    // still 400, proving validation uses `expectedTotalMilliunits` (the YNAB total for a
    // pending row), not the provider amount.
    const lines: SplitLine[] = [
      { lineId: 'sl-1', amount: -107360, categoryId: 'cat-1', categoryName: 'A', memo: null },
      { lineId: 'sl-2', amount: -80000, categoryId: 'cat-2', categoryName: 'B', memo: null },
    ];

    const res = await callPatch({ splitLines: lines }, 's1', 'upd-1');

    expect(res.status).toBe(400);
    const body = (await res.json()) as { problems: Array<{ kind: string }> };
    expect(body.problems.some((p) => p.kind === 'unbalanced')).toBe(true);
  });

  it('200s and persists a valid, balanced split on a NEW row', async () => {
    mocks.session = makeSession({ newTransactions: [newRow({ rowId: 'new-1' })] }); // total -100000
    const lines: SplitLine[] = [
      { lineId: 'sl-1', amount: -60000, categoryId: 'cat-1', categoryName: 'A', memo: null },
      { lineId: 'sl-2', amount: -40000, categoryId: 'cat-2', categoryName: 'B', memo: null },
    ];

    const res = await callPatch({ splitLines: lines });

    expect(res.status).toBe(200);
    const body = (await res.json()) as SyncSessionCandidate;
    expect(body.splitLines).toEqual(lines);
  });

  it('400s and persists nothing when a splitLines amount is a string (caught by sanitizeRowUpdate)', async () => {
    const session = makeSession({ newTransactions: [newRow({ rowId: 'new-1' })] }); // total -100000
    mocks.session = session;
    // A hand-rolled curl (or a buggy client) sending amount as a JSON string — `sanitizeRowUpdate`
    // rejects this structurally before it ever reaches `validateSplitLines`, so the problem here
    // is a field-naming string, not `validateSplitLines`'s `{ kind: 'malformed_amount' }` shape
    // (that shape is still reachable — see the `splits.test.ts` / `validateSplitLines` suite —
    // just not for a type-wrong amount, which never gets that far now).
    const lines = [
      { lineId: 'sl-1', amount: '-100', categoryId: 'cat-1', categoryName: 'A', memo: null },
      { lineId: 'sl-2', amount: -900000, categoryId: 'cat-2', categoryName: 'B', memo: null },
    ];

    const res = await callPatch({ splitLines: lines });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { problems: string[] };
    expect(body.problems.some((p) => p.includes('splitLines'))).toBe(true);
    // Nothing was persisted — the row is untouched.
    expect(session.newTransactions[0]?.splitLines).toBeUndefined();
  });
});

describe('PATCH /api/sessions/[id]/transaction/[rowId] — income-only category policy', () => {
  it('400s a plain categoryId patch putting an income-only category on a NEGATIVE-amount row, and persists nothing', async () => {
    const session = makeSession({
      categories: policyCategories(),
      newTransactions: [
        newRow({
          rowId: 'new-1',
          provider: { date: '2026-06-10', amount: -100, description: 'Shop', type: 'normal' },
        }),
      ],
    });
    mocks.session = session;

    const res = await callPatch({ categoryId: RTA_ID, categoryName: RTA_NAME });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; problems: Array<{ kind: string }> };
    expect(body.error).toContain('income-only');
    expect(body.problems).toEqual([{ kind: 'disallowed_category' }]);
    expect(session.newTransactions[0]?.categoryId).toBeNull();
  });

  it('names the category to the person and never to the log', async () => {
    const log = logCapture();
    await log.start();
    try {
      mocks.session = makeSession({
        categories: policyCategories(),
        newTransactions: [
          newRow({
            rowId: 'new-1',
            provider: { date: '2026-06-10', amount: -7101, description: 'Shop', type: 'normal' },
          }),
        ],
      });
      const res = await callPatch({ categoryId: RTA_ID, categoryName: RTA_NAME });
      expect(((await res.json()) as { error: string }).error).toContain(RTA_NAME);
      expect((await log.records())[0]).toMatchObject({
        event: 'route.refused',
        error: { message: 'An income-only category was set on an expense' },
      });
      for (const content of [RTA_NAME, 'Shop', '7101']) {
        expect(await log.text()).not.toContain(content);
      }
    } finally {
      await log.stop();
    }
  });

  it('200s the same categoryId patch on a POSITIVE-amount (income) row, and calls updateTransaction', async () => {
    mocks.session = makeSession({
      categories: policyCategories(),
      newTransactions: [
        newRow({
          rowId: 'new-1',
          provider: { date: '2026-06-10', amount: 100, description: 'Salary', type: 'normal' },
        }),
      ],
    });
    vi.mocked(updateTransaction).mockClear();

    const res = await callPatch({ categoryId: RTA_ID, categoryName: RTA_NAME });

    expect(res.status).toBe(200);
    expect(updateTransaction).toHaveBeenCalled();
  });

  it('400s a balanced splitLines patch whose lines include an income-only category on an outflow row, and persists nothing', async () => {
    const session = makeSession({
      categories: policyCategories(),
      newTransactions: [
        newRow({
          rowId: 'new-1',
          provider: { date: '2026-06-10', amount: -100, description: 'Shop', type: 'normal' },
        }),
      ],
    }); // total -100000
    mocks.session = session;
    const lines: SplitLine[] = [
      { lineId: 'sl-1', amount: 10000, categoryId: RTA_ID, categoryName: RTA_NAME, memo: null },
      {
        lineId: 'sl-2',
        amount: -110000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
        memo: null,
      },
    ];

    const res = await callPatch({ splitLines: lines });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { problems: Array<{ kind: string }> };
    expect(body.problems.some((p) => p.kind === 'disallowed_category')).toBe(true);
    // Nothing was persisted — the row is untouched.
    expect(session.newTransactions[0]?.splitLines).toBeUndefined();
  });
});

describe('PATCH /api/sessions/[id]/transaction/[rowId] — body parsed, not cast', () => {
  it('400s "Invalid JSON body" on malformed JSON and touches neither loadSession nor updateTransaction', async () => {
    mocks.session = makeSession({ newTransactions: [newRow({ rowId: 'new-1' })] });
    vi.mocked(updateTransaction).mockClear();

    const res = await PATCH(
      routeRequest('/api/sessions/s1/transaction/new-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: '{not json',
      }),
      { params: Promise.resolve({ id: 's1', rowId: 'new-1' }) }
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON body' });
    expect(updateTransaction).not.toHaveBeenCalled();
  });

  it('400s a reviewStatus outside the union, naming the field, and never calls updateTransaction', async () => {
    mocks.session = makeSession({ newTransactions: [newRow({ rowId: 'new-1' })] });
    vi.mocked(updateTransaction).mockClear();

    const res = await callPatch({ reviewStatus: 'yolo' });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; problems: string[] };
    expect(body.problems.some((p) => p.includes('reviewStatus'))).toBe(true);
    expect(updateTransaction).not.toHaveBeenCalled();
  });

  it('drops unknown keys (categoryLocked, splitSuggestion) before calling updateTransaction', async () => {
    mocks.session = makeSession({ newTransactions: [newRow({ rowId: 'new-1' })] });
    vi.mocked(updateTransaction).mockClear();

    const res = await callPatch({ memo: 'm', categoryLocked: true, splitSuggestion: {} });

    expect(res.status).toBe(200);
    expect(updateTransaction).toHaveBeenCalledWith('s1', 'new-1', { memo: 'm' }, undefined);
  });
});

describe('PATCH /api/sessions/[id]/transaction/[rowId] — regression: non-split patches unaffected', () => {
  it('still applies a plain categoryId patch', async () => {
    mocks.session = makeSession({ newTransactions: [newRow({ rowId: 'new-1' })] });

    const res = await callPatch({ categoryId: 'cat-9', categoryName: 'Groceries' });

    expect(res.status).toBe(200);
    const body = (await res.json()) as SyncSessionCandidate;
    expect(body.categoryId).toBe('cat-9');
  });

  it('still applies a transfer patch', async () => {
    mocks.session = makeSession({ newTransactions: [newRow({ rowId: 'new-1' })] });

    const res = await callPatch({
      transferPayeeId: 'tp-1',
      transferAccountId: 'acct-2',
      transferAccountName: 'One Zero',
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as SyncSessionCandidate;
    expect(body.transferPayeeId).toBe('tp-1');
  });
});

describe('PATCH /api/sessions/[id]/transaction/[rowId] — typed store errors, no raw messages', () => {
  it("404s on an unknown rowId via the store's typed ApiError, not message-sniffing", async () => {
    mocks.session = makeSession({ newTransactions: [newRow({ rowId: 'new-1' })] });

    const res = await callPatch({ categoryId: 'cat-9' }, 's1', 'nope');
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(404);
    expect(body).toEqual({ error: 'Transaction not found in session' });
  });

  it('maps an ApiError(400) from the store to a 400 with its own message', async () => {
    mocks.session = makeSession({ newTransactions: [newRow({ rowId: 'new-1' })] });
    mocks.throwOnUpdate = new ApiError(400, 'Invalid session id');

    const res = await callPatch({ categoryId: 'cat-9' }, 's1', 'new-1');
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(400);
    expect(body).toEqual({ error: 'Invalid session id' });
  });

  it('never echoes a raw error message in a 500', async () => {
    mocks.session = makeSession({ newTransactions: [newRow({ rowId: 'new-1' })] });
    mocks.throwOnUpdate = new Error('token=hunter22');

    const res = await callPatch({ categoryId: 'cat-9' }, 's1', 'new-1');
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(500);
    expect(body).toEqual({ error: 'Failed to update transaction' });
  });
});
