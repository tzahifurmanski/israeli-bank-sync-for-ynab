import { SESSION_SCHEMA_VERSION, type SyncSession } from '../types.js';

/**
 * Test-Data-Builder for a sync session. Default shape mirrors the identical local
 * `session`/`sessionOf`/`sess`/`makeSession` helpers duplicated across `review-merge.test.ts`,
 * `category-policy.test.ts` and several `web/` route + store test files. It carries the schema
 * version every file is written with (DECISIONS #125); a test that needs a file from before
 * versions existed drops it (`const { schemaVersion, ...legacy } = session()`).
 */
export function session(overrides: Partial<SyncSession> = {}): SyncSession {
  return {
    schemaVersion: SESSION_SCHEMA_VERSION,
    id: 's1',
    createdAt: '2026-02-01T10:00:00.000Z',
    provider: 'visaCal',
    ynabAccountId: 'acct-1',
    ynabAccountName: 'Visa 7103',
    fetchDateRange: { start: '2026-01-01', end: '2026-02-01' },
    stats: { totalFetched: 0, matched: 0, pendingMatches: 0, new: 0, skipped: 0 },
    newTransactions: [],
    pendingUpdates: [],
    skippedTransactions: [],
    categories: [],
    payeeCategoryMap: [],
    existingPayees: [],
    status: 'pending_review',
    ...overrides,
  };
}
