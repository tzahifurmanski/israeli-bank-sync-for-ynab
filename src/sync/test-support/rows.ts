import type { SyncSessionCandidate, SyncSessionPendingUpdate } from '../types.js';

/**
 * Test-Data-Builder for a NEW-transaction review row. Default shape mirrors the
 * identical local `candidate`/`newRow` helpers duplicated across `review-merge.test.ts`,
 * `category-propagation.test.ts` and several `web/` route + store test files.
 */
export function candidateRow(overrides: Partial<SyncSessionCandidate> = {}): SyncSessionCandidate {
  return {
    rowId: 'new-1',
    provider: { date: '2026-02-01', amount: -100, description: 'Shop', type: 'normal' },
    payeeName: 'Shop',
    payeeAutoResolved: false,
    categorySuggestion: null,
    categoryId: null,
    categoryName: null,
    memo: null,
    reviewStatus: 'pending',
    ...overrides,
  };
}

/**
 * Test-Data-Builder for a PENDING-match review row. Default shape mirrors the
 * identical local `pending`/`pendingRow` helpers duplicated across `review-merge.test.ts`,
 * `category-propagation.test.ts` and several `web/` route + store test files.
 */
export function pendingRow(
  overrides: Partial<SyncSessionPendingUpdate> = {}
): SyncSessionPendingUpdate {
  return {
    rowId: 'upd-1',
    provider: { date: '2026-02-02', amount: -50, description: 'Pend', type: 'normal' },
    ynabTransaction: {
      id: 'y1',
      date: '2026-02-02',
      amount: -50000,
      payee_name: null,
      memo: null,
      import_id: null,
    },
    payeeName: 'Pend',
    categorySuggestion: null,
    categoryId: null,
    categoryName: null,
    memo: null,
    reviewStatus: 'pending',
    ...overrides,
  };
}

/**
 * Preset: the session-route/session-store tests' historical default NEW row — provider `{date:'2026-06-10', amount:-100, description:'Shop', type:'normal'}`.
 * Duplicated byte-for-byte (incl. comments) across `web/src/lib/session-store.test.ts` and the
 * `[rowId]`/`bulk` session-transaction route tests before being promoted here.
 */
export function shopCandidateRow(
  overrides: Partial<SyncSessionCandidate> = {}
): SyncSessionCandidate {
  return candidateRow({
    provider: { date: '2026-06-10', amount: -100, description: 'Shop', type: 'normal' },
    ...overrides,
  });
}

/**
 * Preset: the session-route/session-store tests' historical default PENDING row — provider `{date:'2026-06-12', amount:-88, description:'Pend', type:'normal'}`
 * + ynabTransaction `{id:'y1', date:'2026-06-12', amount:-88000, payee_name:null, memo:null,
 * import_id:null}`. Duplicated byte-for-byte (incl. comments) across the same three files
 * before being promoted here.
 */
export function pendPendingRow(
  overrides: Partial<SyncSessionPendingUpdate> = {}
): SyncSessionPendingUpdate {
  return pendingRow({
    provider: { date: '2026-06-12', amount: -88, description: 'Pend', type: 'normal' },
    ynabTransaction: {
      id: 'y1',
      date: '2026-06-12',
      amount: -88000,
      payee_name: null,
      memo: null,
      import_id: null,
    },
    ...overrides,
  });
}
