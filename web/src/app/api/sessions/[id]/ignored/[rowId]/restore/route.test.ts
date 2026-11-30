import { APP_HOST, routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { session, candidateRow, pendingRow } from '@sync/test-support';
import { createSessionStoreFake } from '@/test-support/session-store-fake';
import type { SyncSession } from '@sync/types';

const mocks = vi.hoisted(() => ({
  session: null as SyncSession | null,
  saved: null as SyncSession | null,
  throwOnMutate: undefined as Error | undefined,
  releaseIgnore: vi.fn(async (_entry: unknown) => true),
}));

vi.mock('@/lib/session-store', () => createSessionStoreFake(mocks));
vi.mock('@/lib/sync-decisions-store', () => ({ releaseIgnore: mocks.releaseIgnore }));

import { POST } from './route';

function callRestore(id = 's1', rowId = 'new-2', origin = `http://${APP_HOST}`) {
  return POST(
    routeRequest(`/api/sessions/${id}/ignored/${rowId}/restore`, {
      method: 'POST',
      headers: { origin },
    }),
    { params: Promise.resolve({ id, rowId }) }
  );
}

const fee = candidateRow({
  rowId: 'new-2',
  provider: {
    date: '2026-09-06',
    amount: 0,
    description: 'דמי כרטיס בנק הפועלים מסטר',
    identifier: '30000000799',
    type: 'installments',
  },
  reviewStatus: 'skipped',
});

function makeSession(over: Partial<SyncSession> = {}): SyncSession {
  return session({
    id: 's1',
    ynabAccountId: 'acct-7103',
    newTransactions: [candidateRow({ rowId: 'new-1' })],
    stats: { totalFetched: 3, matched: 1, pendingMatches: 0, new: 1, skipped: 0, ignored: 1 },
    ignoredRows: [{ side: 'new', row: fee }],
    ...over,
  });
}

beforeEach(() => {
  mocks.session = null;
  mocks.saved = null;
  mocks.throwOnMutate = undefined;
  mocks.releaseIgnore.mockReset().mockResolvedValue(true);
});

describe('POST /api/sessions/[id]/ignored/[rowId]/restore', () => {
  it('moves a new row back into review as pending and drops its ledger ignore', async () => {
    mocks.session = makeSession();

    const res = await callRestore();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rowId: 'new-2', side: 'new', inReview: true });
    expect(mocks.saved!.newTransactions.map((r) => [r.rowId, r.reviewStatus])).toEqual([
      ['new-1', 'pending'],
      ['new-2', 'pending'],
    ]);
    expect(mocks.saved!.ignoredRows).toEqual([]);
    expect(mocks.saved!.stats).toMatchObject({ new: 2, ignored: 0 });
    expect(mocks.releaseIgnore).toHaveBeenCalledWith({
      ynabAccountId: 'acct-7103',
      providerKey: '30000000799|2026-09-06',
      bankAmount: 0,
    });
  });

  it('moves a pending-side row back into pendingUpdates, releasing the pair', async () => {
    const pend = pendingRow({ rowId: 'upd-3', reviewStatus: 'skipped' });
    mocks.session = makeSession({ ignoredRows: [{ side: 'pending', row: pend }] });

    await callRestore('s1', 'upd-3');

    expect(mocks.saved!.pendingUpdates.map((r) => r.rowId)).toEqual(['upd-3']);
    expect(mocks.saved!.stats).toMatchObject({ pendingMatches: 1, ignored: 0 });
    expect(mocks.releaseIgnore).toHaveBeenCalledWith(
      expect.objectContaining({ ynabTransactionId: pend.ynabTransaction.id })
    );
  });

  it('404s an unknown ignored row without touching the session or the ledger', async () => {
    mocks.session = makeSession();

    const res = await callRestore('s1', 'new-99');

    expect(res.status).toBe(404);
    expect(mocks.saved).toBeNull();
    expect(mocks.releaseIgnore).not.toHaveBeenCalled();
  });

  // Deliberately NOT guarded like the row routes: `/sessions` lists finished sessions and links
  // each to `/session/[id]`, which renders its "Ignored (N)" group with Un-ignore. The ledger
  // release is the part that matters there (the row is offered again by the next sync). The
  // row is NOT revived inside the finished session: nothing is imported from there.
  it.each(['imported', 'closed'] as const)(
    'in a %s session, releases the ignore and drops the row from the list without reviving it',
    async (status) => {
      mocks.session = makeSession({ status });

      const res = await callRestore();

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ rowId: 'new-2', side: 'new', inReview: false });
      expect(mocks.releaseIgnore).toHaveBeenCalledTimes(1);
      expect(mocks.saved!.newTransactions.map((r) => r.rowId)).toEqual(['new-1']);
      expect(mocks.saved!.ignoredRows).toEqual([]);
      expect(mocks.saved!.stats).toMatchObject({ new: 1, ignored: 0 });
    }
  );

  it('404s a missing session', async () => {
    const res = await callRestore('s1');
    expect(res.status).toBe(404);
  });

  it('leaves the session as it was when the ledger cannot be updated (no half-restore)', async () => {
    mocks.releaseIgnore.mockReset().mockRejectedValue(new Error('EACCES'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.session = makeSession();

    const res = await callRestore();

    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('EACCES');
    expect(mocks.saved).toBeNull();
  });

  it('rejects a cross-origin request', async () => {
    mocks.session = makeSession();
    const res = await callRestore('s1', 'new-2', 'http://evil.example');
    expect(res.status).toBe(403);
    expect(mocks.saved).toBeNull();
  });
});
