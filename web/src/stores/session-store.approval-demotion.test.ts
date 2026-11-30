import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useSessionStore } from './session-store';
import { candidateRow, session as sess, splitLine, itemAt } from '@sync/test-support';
import { CLEAR_SPLIT } from '@sync/splits';
import type { SyncSessionCandidate } from '@sync/types';

// A patch can make an APPROVED row un-importable — clearing its only categorization,
// dropping a transfer target, etc. `withApprovalDemotion` (src/sync/matcher.ts) is the shared
// pure demotion rule; `web/src/lib/session-store.ts`'s `updateTransaction` is the AUTHORITATIVE
// server chokepoint (covered by `web/src/lib/session-store.lock.test.ts`). This file covers the
// CLIENT chokepoint only — `updateTransaction` in THIS store — which mirrors the demotion once,
// up front, so the optimistic `activeSession`/`activeSessions` copy and the PATCH request body
// can never diverge (same shape as `session-store.transfer-heal.test.ts`).

// provider.amount default is -100 (candidateRow) → -100000 milliunits; the two lines below
// sum to exactly that, so this row is a genuinely COMPLETE, approvable split.
function approvedSplitRow(over: Partial<SyncSessionCandidate> = {}): SyncSessionCandidate {
  return candidateRow({
    reviewStatus: 'approved',
    categoryId: null,
    categoryName: null,
    splitLines: [
      splitLine({ lineId: 'l1', amount: -60000, categoryId: 'cat-1' }),
      splitLine({ lineId: 'l2', amount: -40000, categoryId: 'cat-2' }),
    ],
    ...over,
  });
}

interface Patch {
  url: string;
  body: Record<string, unknown>;
}

/** Stub global.fetch, recording every row PATCH the store issues. */
function stubFetch(): Patch[] {
  const patches: Patch[] = [];
  global.fetch = vi.fn(async (input: unknown, init?: { method?: string; body?: string }) => {
    if (init?.method === 'PATCH') {
      patches.push({
        url: String(input),
        body: JSON.parse(init.body ?? '{}') as Record<string, unknown>,
      });
    }
    return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
  }) as unknown as typeof fetch;
  return patches;
}

const RESET = {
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

beforeEach(() => useSessionStore.setState(RESET));
afterEach(() => vi.restoreAllMocks());

const store = () => useSessionStore.getState();

describe('updateTransaction — approval demotion (client chokepoint)', () => {
  it('demotes the optimistic activeSession row when the patch removes its only categorization', async () => {
    stubFetch();
    useSessionStore.setState({
      activeSession: sess({ newTransactions: [approvedSplitRow({ rowId: 'new-1' })] }),
    });

    await store().updateTransaction('s1', 'new-1', CLEAR_SPLIT);

    expect(store().activeSession!.newTransactions[0]?.reviewStatus).toBe('pending');
  });

  // ⚠️ Load-bearing: without this, the client demotion could be applied only to the optimistic
  // copy (or only to the wire body) and the two would silently diverge — this asserts on the
  // actual PATCH request body, not the in-memory state.
  it('sends the demoted reviewStatus in the PATCH request body', async () => {
    const patches = stubFetch();
    useSessionStore.setState({
      activeSession: sess({ newTransactions: [approvedSplitRow({ rowId: 'new-1' })] }),
    });

    await store().updateTransaction('s1', 'new-1', CLEAR_SPLIT);

    expect(patches).toHaveLength(1);
    expect(patches[0]?.body.reviewStatus).toBe('pending');
    expect(patches[0]?.body.splitLines).toBeNull();
  });

  it('demotes a row inside the multi-account activeSessions slice the same way', async () => {
    const patches = stubFetch();
    useSessionStore.setState({
      activeSession: null,
      activeSessions: [sess({ id: 's2', newTransactions: [approvedSplitRow({ rowId: 'new-1' })] })],
    });

    await store().updateTransaction('s2', 'new-1', CLEAR_SPLIT);

    expect(store().activeSessions[0]?.newTransactions[0]?.reviewStatus).toBe('pending');
    expect(patches[0]?.body.reviewStatus).toBe('pending');
  });

  it('leaves an approved row approved for a harmless patch (memo edit)', async () => {
    const patches = stubFetch();
    useSessionStore.setState({
      activeSession: sess({ newTransactions: [approvedSplitRow({ rowId: 'new-1' })] }),
    });

    await store().updateTransaction('s1', 'new-1', { memo: 'note' });

    expect(store().activeSession!.newTransactions[0]?.reviewStatus).toBe('approved');
    expect(itemAt(patches, 0).body.reviewStatus).toBeUndefined();
  });
});
