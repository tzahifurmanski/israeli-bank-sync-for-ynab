/**
 * Review rows for e2e session fixtures whose `stats` must agree with the rows they carry.
 * `listSyncSessions` counts the waiting rows from the session file, so a fixture
 * with `stats.new: 3` and no `newTransactions` would read as "nothing to review". Same shapes
 * as the rows seeded in `review-merge.spec.ts`; every row is `pending`, with a unique `rowId`.
 */

export function seedNewRows(prefix: string, count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, i) => ({
    rowId: `${prefix}-n${i + 1}`,
    provider: {
      date: '2026-05-20',
      amount: -10 * (i + 1),
      description: `SEED ${prefix} ${i + 1}`,
      type: 'normal',
    },
    payeeName: `Seed ${prefix} ${i + 1}`,
    payeeAutoResolved: false,
    categorySuggestion: null,
    categoryId: null,
    categoryName: null,
    memo: null,
    reviewStatus: 'pending',
  }));
}

export function seedPendingRows(prefix: string, count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, i) => ({
    rowId: `${prefix}-p${i + 1}`,
    provider: {
      date: '2026-05-21',
      amount: -20 * (i + 1),
      description: `SEED PENDING ${prefix} ${i + 1}`,
      type: 'normal',
    },
    ynabTransaction: {
      id: `${prefix}-y${i + 1}`,
      date: '2026-05-20',
      amount: -20000 * (i + 1),
      payee_name: `Seed ${prefix} ${i + 1}`,
      memo: null,
      import_id: null,
      cleared: 'uncleared',
    },
    payeeName: `Seed ${prefix} ${i + 1}`,
    categorySuggestion: null,
    categoryId: null,
    categoryName: null,
    memo: null,
    reviewStatus: 'pending',
  }));
}
