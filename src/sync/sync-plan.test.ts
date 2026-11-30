import {
  buildSyncPlan,
  planItemFor,
  type SyncPlanItem,
  type SyncPlanSessionInput,
} from './sync-plan.js';
import type { DashMappingInput } from './dashboard-view.js';

// ── Fixture factories (mirrors dashboard-view.test.ts style) ─────────────────

function mapping(over: Partial<DashMappingInput> = {}): DashMappingInput {
  return { ynabAccountId: 'id-1', ynabAccountName: 'Acct 1', provider: 'max', ...over };
}

function stats(over: Partial<SyncPlanSessionInput['stats']> = {}): SyncPlanSessionInput['stats'] {
  return { totalFetched: 0, matched: 0, pendingMatches: 0, new: 0, ...over };
}

function session(over: Partial<SyncPlanSessionInput> = {}): SyncPlanSessionInput {
  return {
    ynabAccountId: 'id-1',
    ynabAccountName: 'Acct 1',
    status: 'pending_review',
    createdAt: '2026-06-01T00:00:00.000Z',
    stats: stats(),
    ...over,
  };
}

// Unwrap the first item with a clear failure instead of tripping
// noUncheckedIndexedAccess on `plan[0]`.
function one(plan: SyncPlanItem[]): SyncPlanItem {
  const [item] = plan;
  if (!item) throw new Error('expected buildSyncPlan to return ≥1 item');
  return item;
}

describe('buildSyncPlan', () => {
  it('returns zero counts for an account with no sessions', () => {
    const plan = buildSyncPlan({ mappings: [mapping()], sessions: [] });
    expect(plan).toEqual<SyncPlanItem[]>([
      { acct: 'id-1', name: 'Acct 1', provider: 'max', fetched: 0, matched: 0, neu: 0, pending: 0 },
    ]);
  });

  it('derives counts from a non-imported session', () => {
    const plan = buildSyncPlan({
      mappings: [mapping()],
      sessions: [
        session({ stats: stats({ totalFetched: 16, matched: 12, new: 3, pendingMatches: 1 }) }),
      ],
    });
    expect(one(plan)).toMatchObject({ fetched: 16, matched: 12, neu: 3, pending: 1 });
  });

  it('carries the account name and normalized provider key from the mapping', () => {
    const plan = buildSyncPlan({
      mappings: [
        mapping({ ynabAccountId: 'v1', ynabAccountName: 'Visa · 7103', provider: 'visaCal' }),
      ],
      sessions: [],
    });
    expect(one(plan)).toMatchObject({ acct: 'v1', name: 'Visa · 7103', provider: 'cal' });
  });

  it('ignores imported sessions, counting only the non-imported ones', () => {
    const plan = buildSyncPlan({
      mappings: [mapping()],
      sessions: [
        // Imported → must be excluded from the totals.
        session({
          createdAt: '2026-05-01T00:00:00.000Z',
          status: 'imported',
          stats: stats({ totalFetched: 99, matched: 99, new: 9, pendingMatches: 9 }),
        }),
        // Still pending → its counts are what remain.
        session({
          status: 'pending_review',
          stats: stats({ totalFetched: 20, matched: 15, new: 4, pendingMatches: 2 }),
        }),
      ],
    });
    expect(one(plan)).toMatchObject({ fetched: 20, matched: 15, neu: 4, pending: 2 });
  });

  it('counts partially_imported sessions as non-imported (work remaining)', () => {
    const plan = buildSyncPlan({
      mappings: [mapping()],
      sessions: [
        session({ status: 'partially_imported', stats: stats({ new: 2, pendingMatches: 1 }) }),
      ],
    });
    expect(one(plan)).toMatchObject({ neu: 2, pending: 1 });
  });

  it('yields zeros for a CLOSED session (finished, nothing left to sync into review)', () => {
    const plan = buildSyncPlan({
      mappings: [mapping()],
      sessions: [session({ status: 'closed', stats: stats({ new: 0, pendingMatches: 2 }) })],
    });
    expect(one(plan)).toMatchObject({ neu: 0, pending: 0 });
  });

  it('yields zeros when every session for the account is imported', () => {
    const plan = buildSyncPlan({
      mappings: [mapping()],
      sessions: [
        session({ status: 'imported', stats: stats({ totalFetched: 30, matched: 30, new: 5 }) }),
      ],
    });
    expect(one(plan)).toMatchObject({ fetched: 0, matched: 0, neu: 0, pending: 0 });
  });

  it('counts only the LATEST open session, like the dashboard pending and /review', () => {
    const plan = buildSyncPlan({
      mappings: [mapping()],
      sessions: [
        session({
          createdAt: '2026-06-01T00:00:00.000Z',
          stats: stats({ totalFetched: 5, new: 1, pendingMatches: 1 }),
        }),
        session({
          createdAt: '2026-06-03T00:00:00.000Z',
          stats: stats({ totalFetched: 6, new: 7, pendingMatches: 0 }),
        }),
        session({
          createdAt: '2026-06-02T00:00:00.000Z',
          stats: stats({ totalFetched: 5, new: 2, pendingMatches: 3 }),
        }),
      ],
    });
    expect(one(plan)).toMatchObject({ fetched: 6, neu: 7, pending: 0 });
  });

  it('yields zeros when a NEWER session is done and an older one is still open', () => {
    const plan = buildSyncPlan({
      mappings: [mapping()],
      sessions: [
        session({
          createdAt: '2026-06-01T00:00:00.000Z',
          stats: stats({ totalFetched: 9, new: 4, pendingMatches: 2 }),
        }),
        session({
          status: 'imported',
          createdAt: '2026-06-03T00:00:00.000Z',
          stats: stats({ totalFetched: 9, new: 4, pendingMatches: 2 }),
        }),
      ],
    });
    expect(one(plan)).toMatchObject({ fetched: 0, matched: 0, neu: 0, pending: 0 });
  });

  it('plans a partially_imported session by the rows still waiting, not its sync-time stats', () => {
    const plan = buildSyncPlan({
      mappings: [mapping()],
      sessions: [
        session({
          status: 'partially_imported',
          stats: stats({ new: 5, pendingMatches: 2 }),
          waiting: { new: 1, pendingUpdates: 0 },
        }),
      ],
    });
    expect(one(plan)).toMatchObject({ neu: 1, pending: 0 });
  });

  it('plans an Amex account like any other card', () => {
    const plan = buildSyncPlan({
      mappings: [mapping({ ynabAccountId: 'x', ynabAccountName: 'Amex', provider: 'amex' })],
      sessions: [],
    });
    expect(one(plan)).toMatchObject({ acct: 'x', provider: 'amex' });
  });

  it('drops mappings whose provider does not normalize, keeps supported ones, preserves order', () => {
    const plan = buildSyncPlan({
      mappings: [
        mapping({ ynabAccountId: 'a', ynabAccountName: 'Poalim', provider: 'hapoalim' }),
        mapping({ ynabAccountId: 'b', ynabAccountName: 'Leumi', provider: 'leumi' }), // unsupported
        mapping({ ynabAccountId: 'c', ynabAccountName: 'Max', provider: 'max' }),
      ],
      sessions: [],
    });
    expect(plan.map((p) => p.acct)).toEqual(['a', 'c']);
    expect(plan.map((p) => p.provider)).toEqual(['hapoalim', 'max']);
  });

  it('joins by ynabAccountId, falling back to name when the session lacks an id', () => {
    const plan = buildSyncPlan({
      mappings: [mapping({ ynabAccountId: 'id-9', ynabAccountName: 'Legacy Acct' })],
      sessions: [
        session({ ynabAccountId: '', ynabAccountName: 'Legacy Acct', stats: stats({ new: 5 }) }),
      ],
    });
    expect(one(plan)).toMatchObject({ acct: 'id-9', neu: 5 });
  });
});

describe('planItemFor', () => {
  const inPlan: SyncPlanItem = {
    acct: 'a1',
    name: 'Max',
    provider: 'max',
    fetched: 3,
    matched: 2,
    neu: 1,
    pending: 0,
  };
  const accounts = [
    { id: 'a1', name: 'Max', provider: 'max' as const },
    { id: 'a2', name: 'Visa', provider: 'cal' as const },
  ];

  it('returns the plan item when the plan has the account', () => {
    expect(planItemFor([inPlan], accounts, 'a1')).toBe(inPlan);
  });

  it('derives a zero-count item from the dashboard account when the plan lacks it — /sync must never receive an empty plan', () => {
    expect(planItemFor([inPlan], accounts, 'a2')).toEqual<SyncPlanItem>({
      acct: 'a2',
      name: 'Visa',
      provider: 'cal',
      fetched: 0,
      matched: 0,
      neu: 0,
      pending: 0,
    });
  });

  it('returns null only when neither the plan nor the accounts know the id', () => {
    expect(planItemFor([inPlan], accounts, 'nope')).toBeNull();
  });
});
