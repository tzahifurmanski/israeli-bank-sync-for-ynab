import type { SyncSessionSummary } from '../session-writer.js';

/**
 * Test-Data-Builder for a session-list summary. Default
 * shape mirrors the identical local `summary`/`makeSummary` helpers duplicated across
 * `web/src/app/api/sessions/route.test.ts`, `web/src/app/api/dashboard/route.test.ts`, and
 * `src/sync/sync-cli-core.test.ts`.
 */
export function sessionSummary(overrides: Partial<SyncSessionSummary> = {}): SyncSessionSummary {
  const base = {
    id: 'sess-1',
    createdAt: '2026-03-01T00:00:00.000Z',
    provider: 'max',
    ynabAccountId: 'acct-1',
    ynabAccountName: 'Max - 7101',
    status: 'pending_review' as const,
    stats: { totalFetched: 0, matched: 0, pendingMatches: 0, new: 0, skipped: 0 },
    ...overrides,
  };
  // `waiting` defaults to the sync-time counts (nothing reviewed yet), so a test that overrides
  // `stats` alone still reads as a fresh session.
  return {
    ...base,
    waiting: overrides.waiting ?? {
      new: base.stats.new,
      pendingUpdates: base.stats.pendingMatches,
    },
  };
}
