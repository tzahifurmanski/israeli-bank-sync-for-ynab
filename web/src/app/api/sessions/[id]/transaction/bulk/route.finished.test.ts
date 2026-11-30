import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  session as makeSession,
  candidateRow,
  pendingRow,
  RTA_ID,
  policyCategories,
} from '@sync/test-support';
import { createSessionStoreFake } from '@/test-support/session-store-fake';
import type { SyncSession, SyncSessionStatus } from '@sync/types';

const mocks = vi.hoisted(() => ({
  session: null as SyncSession | null,
  saved: null as SyncSession | null,
  throwOnMutate: undefined as Error | undefined,
}));

vi.mock('@/lib/session-store', () => createSessionStoreFake(mocks));

import { PATCH } from './route';

function callBulk(body: unknown, id = 's1') {
  return PATCH(
    routeRequest(`/api/sessions/${id}/transaction/bulk`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );
}

const HIGH = {
  categoryId: 'groceries',
  categoryName: '🍎 Groceries',
  source: 'payee_history' as const,
  confidence: 'high' as const,
  reason: 'seen before',
};

/** A pending row every approve action accepts, and one every skip action accepts. */
const readyRow = (rowId: string) =>
  candidateRow({
    rowId,
    categoryId: 'groceries',
    categoryName: '🍎 Groceries',
    categorySuggestion: HIGH,
  });
const unreadyRow = (rowId: string) => candidateRow({ rowId, categoryId: null });

const ACTIONS = [
  'approve-auto-categorized',
  'approve-categorized',
  'skip-uncategorized',
  'approve-selected',
  'skip-selected',
] as const;

const bodyFor = (action: (typeof ACTIONS)[number]) =>
  action === 'approve-selected' || action === 'skip-selected'
    ? { action, rowIds: ['new-1', 'new-2'] }
    : { action };

beforeEach(() => {
  mocks.session = null;
  mocks.saved = null;
  mocks.throwOnMutate = undefined;
});

describe('bulk — a finished session is immutable', () => {
  it.each(
    (['imported', 'closed'] as const).flatMap((status) =>
      ACTIONS.map((action) => [status, action] as const)
    )
  )('a %s session: %s is a 409 and changes nothing', async (status, action) => {
    mocks.session = makeSession({
      status: status as SyncSessionStatus,
      categories: policyCategories(),
      newTransactions: [readyRow('new-1'), unreadyRow('new-2')],
    });
    const before = JSON.stringify(mocks.session);

    const res = await callBulk(bodyFor(action));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This review is finished' });
    expect(mocks.saved).toBeNull();
    expect(JSON.stringify(mocks.session)).toBe(before);
  });
});

describe('bulk — an imported row is never touched, even in an open session', () => {
  it.each(ACTIONS)(
    '%s leaves an imported row alone and counts only what changed',
    async (action) => {
      // new-1 is imported; new-2 is the pending row the action may legitimately change. For the
      // approve actions new-2 must be approvable, for the skip actions it must be unready.
      const target = action.startsWith('approve') ? readyRow('new-2') : unreadyRow('new-2');
      const imported = { ...readyRow('new-1'), reviewStatus: 'imported' as const };
      mocks.session = makeSession({
        status: 'partially_imported',
        categories: policyCategories(),
        newTransactions: [imported, target],
        pendingUpdates: [],
      });

      const res = await callBulk(bodyFor(action));

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ updated: 1 });
      expect(mocks.saved!.newTransactions.find((r) => r.rowId === 'new-1')!.reviewStatus).toBe(
        'imported'
      );
      expect(mocks.saved!.newTransactions.find((r) => r.rowId === 'new-2')!.reviewStatus).toBe(
        action.startsWith('approve') ? 'approved' : 'skipped'
      );
    }
  );

  it('an imported PENDING-update row is protected the same way', async () => {
    mocks.session = makeSession({
      status: 'partially_imported',
      categories: policyCategories(),
      pendingUpdates: [
        { ...pendingRow({ rowId: 'upd-1', categoryId: 'groceries' }), reviewStatus: 'imported' },
      ],
    });

    const res = await callBulk({ action: 'skip-selected', rowIds: ['upd-1'] });

    expect(await res.json()).toEqual({ updated: 0 });
    expect(mocks.saved!.pendingUpdates[0]?.reviewStatus).toBe('imported');
  });

  it('approve-selected may still approve a skipped row, skip-selected a pending or approved one', async () => {
    mocks.session = makeSession({
      categories: policyCategories(),
      newTransactions: [
        { ...readyRow('new-1'), reviewStatus: 'skipped' },
        { ...readyRow('new-2'), reviewStatus: 'approved' },
      ],
    });
    expect(
      await (await callBulk({ action: 'approve-selected', rowIds: ['new-1'] })).json()
    ).toEqual({ updated: 1 });
    expect(mocks.saved!.newTransactions[0]?.reviewStatus).toBe('approved');

    expect(await (await callBulk({ action: 'skip-selected', rowIds: ['new-2'] })).json()).toEqual({
      updated: 1,
    });
    expect(mocks.saved!.newTransactions[1]?.reviewStatus).toBe('skipped');
  });

  it('does not count a row that already has the target status', async () => {
    mocks.session = makeSession({
      categories: policyCategories(),
      newTransactions: [{ ...unreadyRow('new-1'), reviewStatus: 'skipped' }],
    });

    const res = await callBulk({ action: 'skip-selected', rowIds: ['new-1'] });

    expect(await res.json()).toEqual({ updated: 0 });
  });
});

describe('bulk — a row whose import got no answer', () => {
  it('changes only its review status, which the edit lock allows, and keeps its mark and fields', async () => {
    const unconfirmed = { ...readyRow('new-1'), reviewStatus: 'approved' as const };
    mocks.session = makeSession({
      status: 'partially_imported',
      categories: policyCategories(),
      newTransactions: [{ ...unconfirmed, createOutcomeUnknown: true }],
    });

    const skipped = await callBulk({ action: 'skip-selected', rowIds: ['new-1'] });
    expect(await skipped.json()).toEqual({ updated: 1 });
    const approved = await callBulk({ action: 'approve-selected', rowIds: ['new-1'] });
    expect(await approved.json()).toEqual({ updated: 1 });

    expect(mocks.saved!.newTransactions[0]).toEqual({
      ...unconfirmed,
      createOutcomeUnknown: true,
    });
  });
});

describe('bulk — approve-selected / skip-selected rowIds', () => {
  it.each(['approve-selected', 'skip-selected'])(
    '%s approves/skips exactly the named rows',
    async (action) => {
      mocks.session = makeSession({
        categories: policyCategories(),
        newTransactions: [readyRow('new-1'), readyRow('new-2'), readyRow('new-3')],
      });

      const res = await callBulk({ action, rowIds: ['new-1', 'new-3'] });

      expect(await res.json()).toEqual({ updated: 2 });
      const want = action === 'approve-selected' ? 'approved' : 'skipped';
      expect(mocks.saved!.newTransactions.map((r) => r.reviewStatus)).toEqual([
        want,
        'pending',
        want,
      ]);
    }
  );

  it('approve-selected still refuses a row the approval rule refuses (income-only on an outflow)', async () => {
    mocks.session = makeSession({
      categories: policyCategories(),
      newTransactions: [candidateRow({ rowId: 'new-1', categoryId: RTA_ID })],
    });

    const res = await callBulk({ action: 'approve-selected', rowIds: ['new-1'] });

    expect(await res.json()).toEqual({ updated: 0 });
  });

  it.each(['approve-selected', 'skip-selected'])('%s 400s without rowIds', async (action) => {
    mocks.session = makeSession({ newTransactions: [readyRow('new-1')] });

    const res = await callBulk({ action });

    expect(res.status).toBe(400);
    expect(mocks.saved).toBeNull();
  });

  it.each([
    ['not an array', 'new-1'],
    ['an array with a non-string', ['new-1', 7]],
    ['an array with an id over 64 chars', ['x'.repeat(65)]],
    ['more than 5000 ids', Array.from({ length: 5001 }, (_, i) => `r${i}`)],
  ])('400s rowIds that are %s, and saves nothing', async (_label, rowIds) => {
    mocks.session = makeSession({ newTransactions: [readyRow('new-1')] });

    const res = await callBulk({ action: 'skip-selected', rowIds });

    expect(res.status).toBe(400);
    expect(mocks.saved).toBeNull();
  });

  it('accepts exactly 5000 ids of exactly 64 chars', async () => {
    mocks.session = makeSession({ newTransactions: [readyRow('new-1')] });
    const rowIds = Array.from({ length: 5000 }, (_, i) => String(i).padStart(64, 'x'));

    const res = await callBulk({ action: 'skip-selected', rowIds });

    expect(res.status).toBe(200);
  });
});
