import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  session as makeSession,
  shopCandidateRow as newRow,
  pendPendingRow as pendingRow,
} from '@sync/test-support';
import type { RowUpdate, SyncSession, SplitLine } from '@sync/types';

// Mock the I/O boundaries `session-store.ts` talks to: the session-writer's disk read/write
// and the project-root cwd resolution. `updateTransaction` itself is the real, unmocked code
// under test — this exercises its actual apply-then-persist logic.
const mocks = vi.hoisted(() => ({
  session: null as SyncSession | null,
  written: null as SyncSession | null,
}));

vi.mock('@sync/session-writer', () => ({
  listSyncSessions: vi.fn(),
  loadSyncSession: vi.fn(async () => {
    if (!mocks.session) throw new Error('ENOENT: no such file');
    return mocks.session;
  }),
  writeSyncSession: vi.fn(async (s: SyncSession) => {
    mocks.written = s;
  }),
  // Heal-on-read of legacy pending memos — exercised for real in session-store.fs.test.ts.
  healLegacyPendingMemos: vi.fn(() => 0),
}));

vi.mock('./project-root', () => ({
  getProjectRoot: () => '/fake/project/root',
}));

import { updateTransaction, loadSession, mutateSession } from './session-store';
import { sanitizeCategorySuggestion } from './row-patch';

const VALID = {
  categoryId: 'cat-1',
  categoryName: '🍎 Groceries',
  source: 'session_learned',
  confidence: 'high',
  reason: 'Same payee as "BE", categorized earlier in this review',
};

const SPLIT: SplitLine[] = [
  { lineId: 'sl-1', amount: -50000, categoryId: 'cat-1', categoryName: 'Groceries', memo: null },
  { lineId: 'sl-2', amount: -50000, categoryId: 'cat-2', categoryName: 'Fuel', memo: null },
];

beforeEach(() => {
  mocks.session = null;
  mocks.written = null;
});

describe('sanitizeCategorySuggestion', () => {
  it('keeps a well-formed suggestion', () => {
    expect(sanitizeCategorySuggestion(VALID)).toEqual(VALID);
  });

  it('drops extra fields rather than writing them into the session file', () => {
    expect(sanitizeCategorySuggestion({ ...VALID, evil: '../../etc/passwd' })).toEqual(VALID);
  });

  it.each([
    ['null', null],
    ['a string', 'groceries'],
    ['a number', 7],
    ['an array', [VALID]],
  ])('returns null for %s', (_label, value) => {
    expect(sanitizeCategorySuggestion(value)).toBeNull();
  });

  it.each([
    ['a missing categoryId', { ...VALID, categoryId: undefined }],
    ['a non-string categoryName', { ...VALID, categoryName: 42 }],
    ['an unknown source', { ...VALID, source: 'vibes' }],
    ['an unknown confidence', { ...VALID, confidence: 'certain' }],
  ])('returns null for %s', (_label, value) => {
    expect(sanitizeCategorySuggestion(value)).toBeNull();
  });

  it('coerces a missing reason to an empty string', () => {
    const { reason: _reason, ...withoutReason } = VALID;
    expect(sanitizeCategorySuggestion(withoutReason)).toEqual({ ...VALID, reason: '' });
  });
});

describe('updateTransaction — splitLines', () => {
  it('persists splitLines on a newTransactions row', async () => {
    mocks.session = makeSession({ newTransactions: [newRow()] });

    await updateTransaction('s1', 'new-1', { splitLines: SPLIT });

    expect(mocks.written?.newTransactions[0]!.splitLines).toEqual(SPLIT);
  });

  it('persists splitLines on a pendingUpdates row — the duplicated-allow-list trap', async () => {
    mocks.session = makeSession({ pendingUpdates: [pendingRow()] });
    // The split is validated INSIDE the store now (against the YNAB amount, -88000 here), so it
    // must balance for this row — the point of the test is the allow-list, not the validation.
    const pendingSplit: SplitLine[] = [
      {
        lineId: 'sl-1',
        amount: -50000,
        categoryId: 'cat-1',
        categoryName: 'Groceries',
        memo: null,
      },
      { lineId: 'sl-2', amount: -38000, categoryId: 'cat-2', categoryName: 'Fuel', memo: null },
    ];

    await updateTransaction('s1', 'upd-1', { splitLines: pendingSplit });

    expect(mocks.written?.pendingUpdates[0]!.splitLines).toEqual(pendingSplit);
  });

  it('clears splitLines on a newTransactions row when the patch sends null', async () => {
    mocks.session = makeSession({ newTransactions: [newRow({ splitLines: SPLIT })] });

    await updateTransaction('s1', 'new-1', { splitLines: null });

    expect(mocks.written?.newTransactions[0]!.splitLines).toBeNull();
  });

  it('clears splitLines on a pendingUpdates row when the patch sends null', async () => {
    mocks.session = makeSession({ pendingUpdates: [pendingRow({ splitLines: SPLIT })] });

    await updateTransaction('s1', 'upd-1', { splitLines: null });

    expect(mocks.written?.pendingUpdates[0]!.splitLines).toBeNull();
  });

  it('leaves splitLines untouched on a newTransactions row when the patch omits the key', async () => {
    mocks.session = makeSession({ newTransactions: [newRow({ splitLines: SPLIT })] });

    await updateTransaction('s1', 'new-1', { categoryId: 'cat-9' });

    expect(mocks.written?.newTransactions[0]!.splitLines).toEqual(SPLIT);
  });

  it('leaves splitLines untouched on a pendingUpdates row when the patch omits the key', async () => {
    mocks.session = makeSession({ pendingUpdates: [pendingRow({ splitLines: SPLIT })] });

    await updateTransaction('s1', 'upd-1', { categoryId: 'cat-9' });

    expect(mocks.written?.pendingUpdates[0]!.splitLines).toEqual(SPLIT);
  });
});

describe('updateTransaction — stale transfer-payee-label heal', () => {
  // See `healStaleTransferPayee`'s doc comment in src/sync/matcher.ts for the full
  // reproduction: the payee picker's transfer branch stamps `payeeName: "Transfer : X"`,
  // and if the user then leaves transfer mode via a category pick or a split save,
  // `CLEAR_TRANSFER` nulls the transfer fields but nothing else ever touches `payeeName` —
  // leaving the row claiming to be an ordinary transaction with a transfer-shaped payee.
  // This is the SERVER chokepoint (`applyRowUpdate`) — the one every API caller reaches,
  // including a direct curl, so it must heal even when the client heal (session-store.ts
  // in web/src/stores) is bypassed entirely.
  const clearTransferPatch = (extra: Partial<RowUpdate> = {}) => ({
    transferPayeeId: null,
    transferAccountId: null,
    transferAccountName: null,
    categoryId: 'cat-1',
    categoryName: 'Groceries',
    ...extra,
  });

  it('heals a stale transfer label on a newTransactions row', async () => {
    mocks.session = makeSession({
      newTransactions: [
        newRow({
          payeeName: 'Transfer : Checking - One Zero',
          provider: {
            date: '2026-06-10',
            amount: -600,
            description: 'העברה מהבנק',
            type: 'normal',
          },
        }),
      ],
    });

    await updateTransaction('s1', 'new-1', clearTransferPatch());

    expect(mocks.written?.newTransactions[0]!.payeeName).toBe('העברה מהבנק');
  });

  // ⚠️ Accepted trade-off, not an oversight: for a PENDING row the import route sends
  // `payee_name: provider.description` to YNAB (see `toYnabUpdateTransactions`), so healing
  // here renames the EXISTING YNAB transaction to the raw bank description on next import.
  // The alternative healing source, `ynabTransaction.payee_name`, was rejected because a
  // rule-driven transfer PLACEHOLDER (the transfer-placeholder tier, docs/reference/sync-logic.md) can
  // itself carry an English `Transfer : <account>` YNAB payee — that field isn't a safe
  // healing source either.
  it('heals a stale transfer label on a pendingUpdates row', async () => {
    mocks.session = makeSession({
      pendingUpdates: [
        pendingRow({
          payeeName: 'Transfer : Checking - One Zero',
          provider: {
            date: '2026-06-12',
            amount: -600,
            description: 'העברה מהבנק',
            type: 'normal',
          },
        }),
      ],
    });

    await updateTransaction('s1', 'upd-1', clearTransferPatch());

    expect(mocks.written?.pendingUpdates[0]!.payeeName).toBe('העברה מהבנק');
  });

  it('does not heal when the patch sets its own payeeName (payee-picker path wins)', async () => {
    mocks.session = makeSession({
      newTransactions: [newRow({ payeeName: 'Transfer : Checking - One Zero' })],
    });

    await updateTransaction('s1', 'new-1', clearTransferPatch({ payeeName: 'Some Real Payee' }));

    expect(mocks.written?.newTransactions[0]!.payeeName).toBe('Some Real Payee');
  });

  it('leaves an ordinary row (payee not a transfer label) untouched', async () => {
    mocks.session = makeSession({ newTransactions: [newRow({ payeeName: 'Shop' })] });

    await updateTransaction('s1', 'new-1', clearTransferPatch());

    expect(mocks.written?.newTransactions[0]!.payeeName).toBe('Shop');
  });
});

describe('updateTransaction — regression: existing fields persist on BOTH branches', () => {
  it('persists categoryId, memo, reviewStatus and the transfer trio on a newTransactions row', async () => {
    mocks.session = makeSession({ newTransactions: [newRow()] });

    await updateTransaction('s1', 'new-1', {
      categoryId: 'cat-1',
      categoryName: 'Groceries',
      memo: 'hello',
      reviewStatus: 'approved',
      transferPayeeId: 'tp-1',
      transferAccountId: 'acct-2',
      transferAccountName: 'One Zero',
    });

    const row = mocks.written!.newTransactions[0];
    expect(row?.categoryId).toBe('cat-1');
    expect(row?.categoryName).toBe('Groceries');
    expect(row?.memo).toBe('hello');
    expect(row?.reviewStatus).toBe('approved');
    expect(row?.transferPayeeId).toBe('tp-1');
    expect(row?.transferAccountId).toBe('acct-2');
    expect(row?.transferAccountName).toBe('One Zero');
  });

  it('persists categoryId, memo, reviewStatus and the transfer trio on a pendingUpdates row', async () => {
    mocks.session = makeSession({ pendingUpdates: [pendingRow()] });

    await updateTransaction('s1', 'upd-1', {
      categoryId: 'cat-1',
      categoryName: 'Groceries',
      memo: 'hello',
      reviewStatus: 'approved',
      transferPayeeId: 'tp-1',
      transferAccountId: 'acct-2',
      transferAccountName: 'One Zero',
    });

    const row = mocks.written!.pendingUpdates[0];
    expect(row?.categoryId).toBe('cat-1');
    expect(row?.categoryName).toBe('Groceries');
    expect(row?.memo).toBe('hello');
    expect(row?.reviewStatus).toBe('approved');
    expect(row?.transferPayeeId).toBe('tp-1');
    expect(row?.transferAccountId).toBe('acct-2');
    expect(row?.transferAccountName).toBe('One Zero');
  });

  it('throws for a rowId that does not exist in either branch', async () => {
    mocks.session = makeSession({ newTransactions: [newRow()] });

    await expect(updateTransaction('s1', 'nope', { categoryId: 'cat-1' })).rejects.toThrow(
      /not found in session/
    );
  });
});

describe('mutateSession — lock and write behavior', () => {
  // Note on strategy: this file mocks `@sync/session-writer` at module scope with a shared
  // in-memory `mocks.session` object (same reference on every `loadSyncSession` call) rather
  // than a real per-call disk read — so proving "the lock holds across the whole callback,
  // write included" by inspecting session STATE after two concurrent calls wouldn't actually
  // distinguish locked from unlocked (both would eventually see the same mutated object either
  // way). Instead these tests track CALLBACK EXECUTION ORDER directly, which does distinguish
  // them: only a lock that isn't released until after the write would keep a second concurrent
  // `mutateSession` call from starting before the first one finishes. The real snapshot-clobber
  // race (a PATCH's disk read landing on a STALE copy) is what `concurrent-edit.scenario.test.ts`
  // proves end to end, against the real, unmocked session-writer.
  it('holds the lock across the whole callback (write included) — a second concurrent call queues behind the first', async () => {
    mocks.session = makeSession();
    const order: string[] = [];

    const first = mutateSession('s1', async (s) => {
      order.push('first:enter');
      await new Promise((r) => setTimeout(r, 20));
      s.status = 'closed';
      order.push('first:exit');
    });

    // No tick-yield needed before issuing `second`: `mutateSession` registers the lock
    // synchronously (before its first `await`), so by the time this line runs the lock is
    // already held — `second` queues behind it purely from call order.
    const second = mutateSession('s1', async () => {
      order.push('second:enter');
      order.push('second:exit');
    });

    await Promise.all([first, second]);

    expect(order).toEqual(['first:enter', 'first:exit', 'second:enter', 'second:exit']);
  });

  it('skipWrite() skips the write', async () => {
    mocks.session = makeSession();

    const result = await mutateSession('s1', async (s, ctx) => {
      s.status = 'closed';
      ctx.skipWrite();
      return 'result';
    });

    expect(result).toBe('result');
    expect(mocks.written).toBeNull();
  });

  it('a throwing callback writes nothing', async () => {
    mocks.session = makeSession();

    await expect(
      mutateSession('s1', async (s) => {
        s.status = 'closed';
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    expect(mocks.written).toBeNull();
  });

  it('writes by default (no skipWrite call)', async () => {
    mocks.session = makeSession();

    await mutateSession('s1', async (s) => {
      s.status = 'closed';
    });

    expect(mocks.written?.status).toBe('closed');
  });

  it('keeps its lock map on globalThis (shared across next-dev route bundles, not one lock per module graph)', async () => {
    mocks.session = makeSession();

    await mutateSession('s1', async () => undefined);

    const g = globalThis as { __ynabSyncSessionLocks?: unknown };
    expect(g.__ynabSyncSessionLocks).toBeInstanceOf(Map);
  });

  it('loadSession is read-only — it never writes', async () => {
    mocks.session = makeSession();

    const loaded = await loadSession('s1');

    expect(loaded.id).toBe(mocks.session.id);
    expect(mocks.written).toBeNull();
  });
});
