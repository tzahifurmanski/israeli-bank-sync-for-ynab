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
import { createSessionStoreFake } from '@/test-support/session-store-fake';
import type { SyncSession, SplitLine } from '@sync/types';

// Mock only the I/O boundaries — `getPredicateAndStatus`'s predicates (isAutoApprovable /
// rowIsApprovable, from the REAL @sync/matcher) run unmocked, so this exercises the actual
// bulk-approve gating logic end to end.
const mocks = vi.hoisted(() => ({
  session: null as SyncSession | null,
  saved: null as SyncSession | null,
  throwOnMutate: undefined as Error | undefined,
}));

vi.mock('@/lib/session-store', () => createSessionStoreFake(mocks));

import { PATCH } from './route';

function callBulk(action: string, rowIds?: string[], id = 's1') {
  return PATCH(
    routeRequest(`/api/sessions/${id}/transaction/bulk`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...(rowIds ? { rowIds } : {}) }),
    }),
    { params: Promise.resolve({ id }) }
  );
}

const HIGH_PAYEE_HISTORY = {
  categoryId: 'cat-1',
  categoryName: 'Groceries',
  source: 'payee_history' as const,
  confidence: 'high' as const,
  reason: 'seen before',
};

const COMPLETE_SPLIT: SplitLine[] = [
  { lineId: 'sl-1', amount: -60000, categoryId: 'cat-1', categoryName: 'A', memo: null },
  { lineId: 'sl-2', amount: -40000, categoryId: 'cat-2', categoryName: 'B', memo: null },
];

const INCOMPLETE_SPLIT: SplitLine[] = [
  { lineId: 'sl-1', amount: -30000, categoryId: 'cat-1', categoryName: 'A', memo: null },
];

beforeEach(() => {
  mocks.session = null;
  mocks.saved = null;
  mocks.throwOnMutate = undefined;
});

it.each(['approve-categorized', 'approve-auto-categorized'])(
  'limits %s to the visible ids',
  async (action) => {
    mocks.session = makeSession({
      newTransactions: ['visible', 'hidden'].map((rowId) =>
        newRow({ rowId, categoryId: 'cat-1', categorySuggestion: HIGH_PAYEE_HISTORY })
      ),
    });
    expect((await callBulk(action, ['visible'])).status).toBe(200);
    expect(mocks.saved?.newTransactions.map((r) => r.reviewStatus)).toEqual([
      'approved',
      'pending',
    ]);
  }
);

describe('PATCH /api/sessions/[id]/transaction/bulk — approve-auto-categorized (isAutoApprovable)', () => {
  it('does NOT approve a high-confidence payee_history row whose categoryId is null', async () => {
    mocks.session = makeSession({
      newTransactions: [newRow({ categoryId: null, categorySuggestion: HIGH_PAYEE_HISTORY })],
    });

    const res = await callBulk('approve-auto-categorized');

    expect(res.status).toBe(200);
    expect(mocks.saved?.newTransactions[0]!.reviewStatus).toBe('pending');
  });

  it('does NOT approve a high-confidence payee_history row whose split is INCOMPLETE — the trap the hand-rolled predicate missed', async () => {
    // A leftover categoryId + a high-confidence payee_history suggestion, but the row's real
    // decision is an unbalanced split. The old hand-rolled predicate only checked
    // `categoryId !== null`, ignoring splitLines entirely — it would have waved this straight
    // through. `isAutoApprovable` requires `rowIsApprovable` FIRST, which routes an incomplete
    // split to `isCompleteSplit` and correctly refuses it.
    mocks.session = makeSession({
      newTransactions: [
        newRow({
          categoryId: 'cat-1',
          categorySuggestion: HIGH_PAYEE_HISTORY,
          splitLines: INCOMPLETE_SPLIT,
        }),
      ],
    });

    const res = await callBulk('approve-auto-categorized');

    expect(res.status).toBe(200);
    expect(mocks.saved?.newTransactions[0]!.reviewStatus).toBe('pending');
  });

  it('regression: still approves a plain high-confidence categorized row', async () => {
    mocks.session = makeSession({
      newTransactions: [newRow({ categoryId: 'cat-1', categorySuggestion: HIGH_PAYEE_HISTORY })],
    });

    await callBulk('approve-auto-categorized');

    expect(mocks.saved?.newTransactions[0]!.reviewStatus).toBe('approved');
  });
});

describe('PATCH /api/sessions/[id]/transaction/bulk — approve-categorized (rowIsApprovable, unchanged)', () => {
  it('approves a complete split row', async () => {
    mocks.session = makeSession({
      newTransactions: [newRow({ categoryId: null, splitLines: COMPLETE_SPLIT })],
    });

    await callBulk('approve-categorized');

    expect(mocks.saved?.newTransactions[0]!.reviewStatus).toBe('approved');
  });

  it('approves a categoryLocked pending row (no category of its own)', async () => {
    mocks.session = makeSession({
      pendingUpdates: [pendingRow({ categoryId: null, categoryLocked: true })],
    });

    await callBulk('approve-categorized');

    expect(mocks.saved?.pendingUpdates[0]!.reviewStatus).toBe('approved');
  });

  it('regression: still approves a plain categorized row and a transfer row', async () => {
    mocks.session = makeSession({
      newTransactions: [
        newRow({ rowId: 'reg-1', categoryId: 'cat-1' }),
        newRow({ rowId: 'xfer-1', categoryId: null, transferPayeeId: 'tp-1' }),
      ],
    });

    await callBulk('approve-categorized');

    const rows = mocks.saved?.newTransactions ?? [];
    expect(rows.every((r) => r.reviewStatus === 'approved')).toBe(true);
  });
});

describe('PATCH /api/sessions/[id]/transaction/bulk — approve-categorized: income-only split-line policy', () => {
  const RTA_SPLIT: SplitLine[] = [
    {
      lineId: 'sl-1',
      amount: -70000,
      categoryId: 'groceries',
      categoryName: '🍎 Groceries',
      memo: null,
    },
    { lineId: 'sl-2', amount: -30000, categoryId: RTA_ID, categoryName: RTA_NAME, memo: null },
  ];

  it('does NOT approve a pending outflow row whose only categorization is a complete split containing an income-only (RTA) line', async () => {
    mocks.session = makeSession({
      categories: policyCategories(),
      newTransactions: [newRow({ categoryId: null, splitLines: RTA_SPLIT })],
    });

    const res = await callBulk('approve-categorized');
    const body = (await res.json()) as { updated: number };

    expect(body.updated).toBe(0);
    expect(mocks.saved?.newTransactions[0]!.reviewStatus).toBe('pending');
  });

  it('still approves an identical split whose categories are all ordinary', async () => {
    const OK_SPLIT: SplitLine[] = [
      {
        lineId: 'sl-1',
        amount: -70000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
        memo: null,
      },
      {
        lineId: 'sl-2',
        amount: -30000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
        memo: null,
      },
    ];
    mocks.session = makeSession({
      categories: policyCategories(),
      newTransactions: [newRow({ categoryId: null, splitLines: OK_SPLIT })],
    });

    const res = await callBulk('approve-categorized');
    const body = (await res.json()) as { updated: number };

    expect(body.updated).toBe(1);
    expect(mocks.saved?.newTransactions[0]!.reviewStatus).toBe('approved');
  });
});

describe('PATCH /api/sessions/[id]/transaction/bulk — skip-uncategorized (rowIsApprovable, unchanged)', () => {
  it('refuses to skip a complete split row', async () => {
    mocks.session = makeSession({
      newTransactions: [newRow({ categoryId: null, splitLines: COMPLETE_SPLIT })],
    });

    await callBulk('skip-uncategorized');

    expect(mocks.saved?.newTransactions[0]!.reviewStatus).toBe('pending');
  });

  it('refuses to skip a categoryLocked pending row', async () => {
    mocks.session = makeSession({
      pendingUpdates: [pendingRow({ categoryId: null, categoryLocked: true })],
    });

    await callBulk('skip-uncategorized');

    expect(mocks.saved?.pendingUpdates[0]!.reviewStatus).toBe('pending');
  });

  it('still skips a genuinely uncategorized row', async () => {
    mocks.session = makeSession({ newTransactions: [newRow({ categoryId: null })] });

    await callBulk('skip-uncategorized');

    expect(mocks.saved?.newTransactions[0]!.reviewStatus).toBe('skipped');
  });
});

describe('PATCH /api/sessions/[id]/transaction/bulk — no raw error messages', () => {
  it('never echoes a raw error message in a 500', async () => {
    mocks.session = makeSession({ newTransactions: [newRow()] });
    mocks.throwOnMutate = new Error('token=hunter22');

    const res = await callBulk('approve-categorized');
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(500);
    expect(body).toEqual({ error: 'Failed to bulk update transactions' });
  });
});

describe('PATCH /api/sessions/[id]/transaction/bulk — body parsed, action never echoed', () => {
  it('400s "Invalid JSON body" on malformed JSON and saves nothing', async () => {
    mocks.session = makeSession({ newTransactions: [newRow()] });

    const res = await PATCH(
      routeRequest('/api/sessions/s1/transaction/bulk', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: '{not json',
      }),
      { params: Promise.resolve({ id: 's1' }) }
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON body' });
    expect(mocks.saved).toBeNull();
  });

  it('400s a non-string action without echoing the value, and saves nothing', async () => {
    mocks.session = makeSession({ newTransactions: [newRow()] });

    const res = await callBulk(5 as unknown as string);

    expect(res.status).toBe(400);
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain('5');
    expect(mocks.saved).toBeNull();
  });

  it('400s an unknown action without echoing the value, and saves nothing', async () => {
    mocks.session = makeSession({ newTransactions: [newRow()] });

    const res = await callBulk('<script>');

    expect(res.status).toBe(400);
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain('<script>');
    expect(mocks.saved).toBeNull();
  });
});
