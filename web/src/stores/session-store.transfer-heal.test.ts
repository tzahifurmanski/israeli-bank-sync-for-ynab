// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useSessionStore } from './session-store';
import { resetSessionStore, stubFetch } from './test-support/session-store';
import { candidateRow, session as sess, itemAt } from '@sync/test-support';
import type { SyncSessionCandidate } from '@sync/types';

// See `healStaleTransferPayee`'s doc comment in src/sync/matcher.ts for the full
// reproduction/rationale. This file covers the CLIENT chokepoint only —
// `updateTransaction` in this store — which heals once, up front, so the optimistic
// `activeSession`/`activeSessions` copy and the PATCH request body can never diverge.
// The server chokepoint (`applyRowUpdate` in web/src/lib/row-patch.ts) is covered by
// web/src/lib/session-store.test.ts.

// ── Fixtures ──────────────────────────────────────────────────────────────────
// `sess` is the shared `@sync/test-support` `session` builder used directly — its
// ynabAccountId/ynabAccountName defaults differ from this file's old local helper, but
// nothing below asserts on either. `candidate` overrides only the two things this file's
// tests actually depend on: the stale transfer-label payeeName and the raw bank
// description the heal falls back to.

const STALE_LABEL = 'Transfer : Checking - One Zero';
const BANK_DESCRIPTION = 'העברה מהבנק';

function candidate(over: Partial<SyncSessionCandidate> = {}): SyncSessionCandidate {
  return candidateRow({
    provider: { date: '2026-02-01', amount: -100, description: BANK_DESCRIPTION, type: 'normal' },
    payeeName: STALE_LABEL,
    ...over,
  });
}

const CLEAR_TRANSFER_PATCH = {
  transferPayeeId: null,
  transferAccountId: null,
  transferAccountName: null,
  categoryId: 'cat-1',
  categoryName: 'Groceries',
};

beforeEach(() => resetSessionStore());
afterEach(() => vi.restoreAllMocks());

const store = () => useSessionStore.getState();

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('updateTransaction — transfer-payee-label heal (client chokepoint)', () => {
  it('heals the optimistic activeSession copy when clearing a stale transfer label', async () => {
    stubFetch();
    useSessionStore.setState({
      activeSession: sess({ newTransactions: [candidate({ rowId: 'new-1' })] }),
    });

    await store().updateTransaction('s1', 'new-1', CLEAR_TRANSFER_PATCH);

    expect(store().activeSession!.newTransactions[0]?.payeeName).toBe(BANK_DESCRIPTION);
  });

  // ⚠️ Load-bearing: without this, the client heal could be applied only to the optimistic
  // copy (or only to the wire body) and the two would silently diverge — this asserts on
  // the actual PATCH request body, not the in-memory state.
  it('sends the healed payeeName in the PATCH request body', async () => {
    const patches = stubFetch();
    useSessionStore.setState({
      activeSession: sess({ newTransactions: [candidate({ rowId: 'new-1' })] }),
    });

    await store().updateTransaction('s1', 'new-1', CLEAR_TRANSFER_PATCH);

    expect(patches).toHaveLength(1);
    expect(patches[0]?.body.payeeName).toBe(BANK_DESCRIPTION);
  });

  it('heals a row inside the multi-account activeSessions slice the same way', async () => {
    const patches = stubFetch();
    useSessionStore.setState({
      activeSession: null,
      activeSessions: [sess({ id: 's2', newTransactions: [candidate({ rowId: 'new-1' })] })],
    });

    await store().updateTransaction('s2', 'new-1', CLEAR_TRANSFER_PATCH);

    expect(store().activeSessions[0]?.newTransactions[0]?.payeeName).toBe(BANK_DESCRIPTION);
    expect(patches[0]?.body.payeeName).toBe(BANK_DESCRIPTION);
  });

  it('leaves an ordinary row (payee not a transfer label) untouched — no payeeName added', async () => {
    const patches = stubFetch();
    useSessionStore.setState({
      activeSession: sess({
        newTransactions: [candidate({ rowId: 'new-1', payeeName: 'Shop' })],
      }),
    });

    await store().updateTransaction('s1', 'new-1', CLEAR_TRANSFER_PATCH);

    expect(itemAt(patches, 0).body.payeeName).toBeUndefined();
    expect(store().activeSession!.newTransactions[0]?.payeeName).toBe('Shop');
  });
});
