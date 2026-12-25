import {
  gid,
  parseGid,
  tabPredicate,
  searchMatcher,
  compareRows,
  reviewSections,
  mergeTransactions,
  getMergedView,
  getSessionView,
  accountSummaries,
  withIgnoredRowRestored,
  withRowUnIgnored,
  type ReviewSort,
} from './review-merge.js';
import {
  candidateRow as candidate,
  pendingRow as pending,
  session as sessionOf,
} from './test-support/index.js';
import type { CategorySuggestion, SyncSessionStatus } from './types.js';

// ── Fixture factories ────────────────────────────────────────────────────────

function suggestion(over: Partial<CategorySuggestion> = {}): CategorySuggestion {
  return {
    categoryId: 'cat-1',
    categoryName: 'Groceries',
    source: 'payee_history',
    confidence: 'high',
    reason: 'seen before',
    ...over,
  };
}

const ASC: ReviewSort = { field: 'date', direction: 'asc' };

// ── gid / parseGid ───────────────────────────────────────────────────────────

describe('gid / parseGid', () => {
  it('composes a namespaced key', () => {
    expect(gid('2026-02-07T14-30_visaCal_7103', 'new-1')).toBe(
      '2026-02-07T14-30_visaCal_7103::new-1'
    );
  });

  it('round-trips through parseGid', () => {
    const g = gid('s-abc', 'upd-3');
    expect(parseGid(g)).toEqual({ sessionId: 's-abc', rowId: 'upd-3' });
  });

  it('disambiguates colliding rowIds across sessions', () => {
    const a = gid('sessA', 'new-1');
    const b = gid('sessB', 'new-1');
    expect(a).not.toBe(b);
    expect(parseGid(a).sessionId).toBe('sessA');
    expect(parseGid(b).sessionId).toBe('sessB');
  });
});

// ── tagging via mergeTransactions ────────────────────────────────────────────

describe('mergeTransactions tagging', () => {
  it('tags each row with underscore-prefixed session metadata, preserving the base shape', () => {
    const merged = mergeTransactions([
      sessionOf({
        id: 's1',
        ynabAccountId: 'acct-1',
        ynabAccountName: 'Visa 7103',
        provider: 'visaCal',
        newTransactions: [candidate({ rowId: 'new-1' })],
      }),
    ]);
    const row = merged.newTransactions[0]!;
    // tags
    expect(row.__sessionId).toBe('s1');
    expect(row.__ynabAccountId).toBe('acct-1');
    expect(row.__accountName).toBe('Visa 7103');
    expect(row.__provider).toBe('cal'); // normalized from 'visaCal'
    expect(row.__kind).toBe('card');
    // base shape untouched
    expect(row.rowId).toBe('new-1');
    expect(row.payeeName).toBe('Shop');
    expect(row.provider.amount).toBe(-100);
  });

  it('derives bank kind + normalized provider for bank providers', () => {
    const merged = mergeTransactions([
      sessionOf({ provider: 'hapoalim', newTransactions: [candidate()] }),
    ]);
    expect(merged.newTransactions[0]!.__provider).toBe('hapoalim');
    expect(merged.newTransactions[0]!.__kind).toBe('bank');
  });

  it('concatenates rows across sessions in input order', () => {
    const merged = mergeTransactions([
      sessionOf({ id: 'sA', newTransactions: [candidate({ rowId: 'new-1' })] }),
      sessionOf({ id: 'sB', newTransactions: [candidate({ rowId: 'new-1' })] }),
    ]);
    expect(merged.newTransactions.map((r) => r.__sessionId)).toEqual(['sA', 'sB']);
    // colliding rowIds remain distinguishable via the tag
    expect(merged.newTransactions.map((r) => gid(r.__sessionId, r.rowId))).toEqual([
      'sA::new-1',
      'sB::new-1',
    ]);
  });

  it('keeps new and pending in separate buckets', () => {
    const merged = mergeTransactions([
      sessionOf({ newTransactions: [candidate()], pendingUpdates: [pending()] }),
    ]);
    expect(merged.newTransactions).toHaveLength(1);
    expect(merged.pendingUpdates).toHaveLength(1);
    expect(merged.pendingUpdates[0]!.__sessionId).toBe('s1');
  });
});

// ── lifted predicates (parity with the single-session store logic) ────────────

describe('tabPredicate', () => {
  it('all → every row', () => {
    expect(tabPredicate(candidate({ reviewStatus: 'skipped' }), 'all')).toBe(true);
  });
  it('new → pending AND no category', () => {
    expect(tabPredicate(candidate({ reviewStatus: 'pending', categoryId: null }), 'new')).toBe(
      true
    );
    expect(tabPredicate(candidate({ reviewStatus: 'pending', categoryId: 'c' }), 'new')).toBe(
      false
    );
  });
  it('pending → any pending', () => {
    expect(tabPredicate(candidate({ reviewStatus: 'pending', categoryId: 'c' }), 'pending')).toBe(
      true
    );
    expect(tabPredicate(candidate({ reviewStatus: 'approved' }), 'pending')).toBe(false);
  });
  it('needs-review → pending with no category OR non-high confidence', () => {
    // no category
    expect(
      tabPredicate(candidate({ reviewStatus: 'pending', categoryId: null }), 'needs-review')
    ).toBe(true);
    // categorized + low confidence
    expect(
      tabPredicate(
        candidate({
          reviewStatus: 'pending',
          categoryId: 'c',
          categorySuggestion: suggestion({ confidence: 'low' }),
        }),
        'needs-review'
      )
    ).toBe(true);
    // categorized + high confidence → NOT needs-review
    expect(
      tabPredicate(
        candidate({
          reviewStatus: 'pending',
          categoryId: 'c',
          categorySuggestion: suggestion({ confidence: 'high' }),
        }),
        'needs-review'
      )
    ).toBe(false);
    // categorized + NULL suggestion → still needs-review (undefined !== 'high')
    expect(
      tabPredicate(
        candidate({ reviewStatus: 'pending', categoryId: 'c', categorySuggestion: null }),
        'needs-review'
      )
    ).toBe(true);
  });
  it('approved → only approved', () => {
    expect(tabPredicate(candidate({ reviewStatus: 'approved' }), 'approved')).toBe(true);
    expect(tabPredicate(candidate({ reviewStatus: 'pending' }), 'approved')).toBe(false);
  });
  it("'new' means UNCATEGORIZED-and-pending — a pending UPDATE row with no category is in the 'new' tab too (the name collides with ReviewType 'new'; rename deferred)", () => {
    expect(tabPredicate(pending({ reviewStatus: 'pending', categoryId: null }), 'new')).toBe(true);
    expect(tabPredicate(pending({ reviewStatus: 'pending', categoryId: 'c' }), 'new')).toBe(false);
  });
});

describe('searchMatcher', () => {
  it('finds either direction by magnitude and respects an explicit sign', () => {
    const provider = {
      date: '2026-03-01',
      amount: 250,
      description: 'Cafe',
      type: 'normal' as const,
    };
    const income = candidate({ provider });
    const expense = pending({ provider: { ...provider, amount: -250 } });
    for (const query of ['250', '250.00', '250.0']) {
      expect(searchMatcher(income, query)).toBe(true);
      expect(searchMatcher(expense, query)).toBe(true);
    }
    expect(searchMatcher(expense, '-250')).toBe(true);
    expect(searchMatcher(income, '-250')).toBe(false);
    expect(searchMatcher(expense, '+250.00')).toBe(false);
    expect(searchMatcher(income, '+250.00')).toBe(true);
    expect(searchMatcher(expense, '−₪250.00')).toBe(true);
  });

  it('searches grouped amounts and fractional values as displayed', () => {
    const row = candidate({
      provider: { date: '2026-03-01', amount: -1234.5, description: 'Cafe', type: 'normal' },
    });
    expect(searchMatcher(row, '−₪1,234.50')).toBe(true);
    expect(searchMatcher(row, '1234.5')).toBe(true);
    expect(searchMatcher(row, '1234.51')).toBe(false);
    expect(searchMatcher(row, '234')).toBe(false);
  });

  it('combines inclusive dates, category and search on both screens', () => {
    const provider = {
      date: '2026-03-01',
      amount: 250,
      description: 'Cafe',
      type: 'normal' as const,
    };
    const session = sessionOf({
      newTransactions: [
        candidate({ provider, categoryId: null }),
        candidate({ provider, categoryId: 'food' }),
        candidate({ provider: { ...provider, date: '2026-02-28' }, categoryId: null }),
      ],
      pendingUpdates: [
        pending({ provider: { ...provider, date: '2026-03-31' }, categoryId: null }),
        pending({ provider: { ...provider, date: '2026-04-01' }, categoryId: null }),
      ],
    });
    const args = {
      filter: {
        tab: 'all' as const,
        type: 'all' as const,
        from: '2026-03-01',
        to: '2026-03-31',
        categoryId: null,
      },
      sort: ASC,
      search: '250',
    };
    for (const view of [
      getSessionView(session, args),
      getMergedView({ ...args, sessions: [session], accountFilter: null }),
    ]) {
      expect(view.newTransactions).toHaveLength(1);
      expect(view.newTransactions[0]?.categoryId).toBeNull();
      expect(view.pendingUpdates.map((r) => r.provider.date)).toEqual(['2026-03-31']);
    }
    const food = getSessionView(session, {
      ...args,
      filter: { ...args.filter, categoryId: 'food' },
    });
    expect(food.newTransactions.map((r) => r.categoryId)).toEqual(['food']);
    expect(food.pendingUpdates).toHaveLength(0);
  });
  const row = candidate({
    payeeName: 'Aroma Cafe',
    provider: {
      date: '2026-02-01',
      amount: -20,
      description: 'AROMA TLV',
      memo: 'latte',
      type: 'normal',
    },
    categoryName: 'Dining Out',
  });
  it('matches payee, description, category, and memo (case-insensitive)', () => {
    expect(searchMatcher(row, 'aroma cafe')).toBe(true);
    expect(searchMatcher(row, 'tlv')).toBe(true);
    expect(searchMatcher(row, 'dining')).toBe(true);
    expect(searchMatcher(row, 'LATTE')).toBe(true);
  });
  it('returns false when nothing matches', () => {
    expect(searchMatcher(row, 'zzz')).toBe(false);
  });
  it('empty / whitespace query matches everything', () => {
    expect(searchMatcher(row, '')).toBe(true);
    expect(searchMatcher(row, '   ')).toBe(true);
  });
  it('tolerates null categoryName / memo', () => {
    expect(searchMatcher(candidate({ categoryName: null, memo: null }), 'shop')).toBe(true);
  });
  it("matches the row's OWN (user-edited) memo, not only the bank's provider.memo", () => {
    const edited = candidate({
      memo: 'split with Sam',
      provider: {
        date: '2026-02-01',
        amount: -20,
        description: 'AROMA TLV',
        memo: 'latte',
        type: 'normal',
      },
    });
    expect(searchMatcher(edited, 'sam')).toBe(true); // row.memo
    expect(searchMatcher(edited, 'latte')).toBe(true); // provider.memo still searchable
  });
});

describe('compareRows', () => {
  const early = candidate({
    provider: { date: '2026-02-01', amount: -100, description: 'a', type: 'normal' },
    payeeName: 'Aaa',
  });
  const late = candidate({
    provider: { date: '2026-02-05', amount: -10, description: 'z', type: 'normal' },
    payeeName: 'Zzz',
  });
  it('sorts by date asc/desc', () => {
    expect(compareRows(early, late, { field: 'date', direction: 'asc' })).toBeLessThan(0);
    expect(compareRows(early, late, { field: 'date', direction: 'desc' })).toBeGreaterThan(0);
  });
  it('sorts by amount (signed)', () => {
    expect(compareRows(early, late, { field: 'amount', direction: 'asc' })).toBeLessThan(0); // -100 < -10
  });
  it('puts a payee’s pending updates and new transactions in one section', () => {
    const update = pending({ payeeName: early.payeeName, provider: late.provider });
    const groups = reviewSections([early, late], [update], { ...ASC, groupByPayee: true });
    expect(groups.map((group) => group.rows)).toEqual([[early, update], [late]]);
  });

  it('groups a payee’s rows together while retaining the date order within each group', () => {
    const third = { ...late, payeeName: early.payeeName };
    const rows = [third, late, early].sort((a, b) =>
      compareRows(a, b, { ...ASC, groupByPayee: true })
    );
    expect(rows).toEqual([early, third, late]);
  });

  it('sorts by payee', () => {
    expect(compareRows(early, late, { field: 'payee', direction: 'asc' })).toBeLessThan(0);
  });
  it('sorts by status', () => {
    const ap = candidate({ reviewStatus: 'approved' });
    const pe = candidate({ reviewStatus: 'pending' });
    expect(compareRows(ap, pe, { field: 'status', direction: 'asc' })).toBeLessThan(0); // 'approved' < 'pending'
  });
});

// ── getMergedView (merge + filters + accountFilter + stable sort) ─────────────

describe('getSessionView (the single-session screen)', () => {
  const one = sessionOf({
    newTransactions: [
      candidate({
        rowId: 'new-1',
        provider: { date: '2026-02-03', amount: -30, description: 'CAFE ROMA', type: 'normal' },
        payeeName: 'Cafe Roma',
      }),
      candidate({
        rowId: 'new-2',
        reviewStatus: 'approved',
        provider: { date: '2026-02-01', amount: -10, description: 'KIOSK 7', type: 'normal' },
        payeeName: 'Kiosk',
      }),
    ],
    pendingUpdates: [pending({ rowId: 'upd-1', payeeName: 'Delta' })],
  });
  const ALL = { filter: { tab: 'all', type: 'all' }, sort: ASC, search: '' } as const;

  it('no session: nothing to show', () => {
    expect(getSessionView(null, ALL)).toEqual({ newTransactions: [], pendingUpdates: [] });
  });

  it('sorts each list, without reordering the session it was given', () => {
    const view = getSessionView(one, ALL);
    expect(view.newTransactions.map((r) => r.rowId)).toEqual(['new-2', 'new-1']);
    expect(view.pendingUpdates.map((r) => r.rowId)).toEqual(['upd-1']);
    expect(one.newTransactions.map((r) => r.rowId)).toEqual(['new-1', 'new-2']);
  });

  it('the type filter empties the other list', () => {
    expect(
      getSessionView(one, { ...ALL, filter: { tab: 'all', type: 'new' } }).pendingUpdates
    ).toEqual([]);
    expect(
      getSessionView(one, { ...ALL, filter: { tab: 'all', type: 'update' } }).newTransactions
    ).toEqual([]);
  });

  it('applies the tab and the search, as the merged view does', () => {
    const approved = getSessionView(one, { ...ALL, filter: { tab: 'approved', type: 'all' } });
    expect(approved.newTransactions.map((r) => r.rowId)).toEqual(['new-2']);

    const searched = getSessionView(one, { ...ALL, search: '  roma ' });
    expect(searched.newTransactions.map((r) => r.rowId)).toEqual(['new-1']);
    expect(searched.pendingUpdates).toEqual([]);
  });
});

describe('getMergedView', () => {
  const twoAccounts = [
    sessionOf({
      id: 'sA',
      ynabAccountId: 'acct-A',
      ynabAccountName: 'Visa A',
      provider: 'visaCal',
      newTransactions: [
        candidate({
          rowId: 'new-1',
          provider: { date: '2026-02-03', amount: -30, description: 'A-three', type: 'normal' },
          payeeName: 'Alpha',
        }),
        candidate({
          rowId: 'new-2',
          reviewStatus: 'approved',
          provider: { date: '2026-02-01', amount: -10, description: 'A-one', type: 'normal' },
          payeeName: 'Beta',
        }),
      ],
    }),
    sessionOf({
      id: 'sB',
      ynabAccountId: 'acct-B',
      ynabAccountName: 'Max B',
      provider: 'max',
      newTransactions: [
        candidate({
          rowId: 'new-1',
          provider: { date: '2026-02-02', amount: -20, description: 'B-two', type: 'normal' },
          payeeName: 'Gamma',
        }),
      ],
      pendingUpdates: [pending({ rowId: 'upd-1', payeeName: 'Delta' })],
    }),
  ];

  it('merges all accounts when accountFilter is null and sorts globally by date', () => {
    const view = getMergedView({
      sessions: twoAccounts,
      filter: { tab: 'all', type: 'all' },
      sort: ASC,
      search: '',
      accountFilter: null,
    });
    expect(view.newTransactions.map((r) => r.provider.date)).toEqual([
      '2026-02-01',
      '2026-02-02',
      '2026-02-03',
    ]);
    // a row from each account is present
    expect(new Set(view.newTransactions.map((r) => r.__ynabAccountId))).toEqual(
      new Set(['acct-A', 'acct-B'])
    );
    expect(view.pendingUpdates).toHaveLength(1);
  });

  it('narrows to a single account when accountFilter is set', () => {
    const view = getMergedView({
      sessions: twoAccounts,
      filter: { tab: 'all', type: 'all' },
      sort: ASC,
      search: '',
      accountFilter: 'acct-B',
    });
    expect(view.newTransactions.every((r) => r.__ynabAccountId === 'acct-B')).toBe(true);
    expect(view.newTransactions).toHaveLength(1);
    expect(view.pendingUpdates).toHaveLength(1);
  });

  it('type filter empties the other bucket', () => {
    const onlyNew = getMergedView({
      sessions: twoAccounts,
      filter: { tab: 'all', type: 'new' },
      sort: ASC,
      search: '',
      accountFilter: null,
    });
    expect(onlyNew.pendingUpdates).toHaveLength(0);
    const onlyUpd = getMergedView({
      sessions: twoAccounts,
      filter: { tab: 'all', type: 'update' },
      sort: ASC,
      search: '',
      accountFilter: null,
    });
    expect(onlyUpd.newTransactions).toHaveLength(0);
  });

  it('applies the tab filter across sessions', () => {
    const approved = getMergedView({
      sessions: twoAccounts,
      filter: { tab: 'approved', type: 'all' },
      sort: ASC,
      search: '',
      accountFilter: null,
    });
    expect(approved.newTransactions.map((r) => r.payeeName)).toEqual(['Beta']);
  });

  it('applies search across sessions', () => {
    const view = getMergedView({
      sessions: twoAccounts,
      filter: { tab: 'all', type: 'all' },
      sort: ASC,
      search: 'gamma',
      accountFilter: null,
    });
    expect(view.newTransactions.map((r) => r.payeeName)).toEqual(['Gamma']);
  });

  it('uses a deterministic gid tiebreaker when the sort key ties across sessions', () => {
    const tie = [
      sessionOf({
        id: 'sB',
        ynabAccountId: 'acct-B',
        newTransactions: [
          candidate({
            rowId: 'new-1',
            provider: { date: '2026-02-02', amount: -1, description: 'x', type: 'normal' },
          }),
        ],
      }),
      sessionOf({
        id: 'sA',
        ynabAccountId: 'acct-A',
        newTransactions: [
          candidate({
            rowId: 'new-1',
            provider: { date: '2026-02-02', amount: -1, description: 'x', type: 'normal' },
          }),
        ],
      }),
    ];
    const view = getMergedView({
      sessions: tie,
      filter: { tab: 'all', type: 'all' },
      sort: { field: 'date', direction: 'asc' },
      search: '',
      accountFilter: null,
    });
    // equal dates → tiebreak by gid ('sA::new-1' < 'sB::new-1') regardless of session input order
    expect(view.newTransactions.map((r) => gid(r.__sessionId, r.rowId))).toEqual([
      'sA::new-1',
      'sB::new-1',
    ]);
  });
});

// ── accountSummaries (for filter chips) ───────────────────────────────────────

describe('accountSummaries', () => {
  it('returns one entry per account with provider, name, and total row count, in first-seen order', () => {
    const sessions = [
      sessionOf({
        id: 'sA',
        ynabAccountId: 'acct-A',
        ynabAccountName: 'Visa A',
        provider: 'visaCal',
        newTransactions: [candidate(), candidate({ rowId: 'new-2' })],
        pendingUpdates: [pending()],
      }),
      sessionOf({
        id: 'sB',
        ynabAccountId: 'acct-B',
        ynabAccountName: 'Max B',
        provider: 'max',
        newTransactions: [candidate()],
      }),
    ];
    expect(accountSummaries(sessions)).toEqual([
      { ynabAccountId: 'acct-A', accountName: 'Visa A', provider: 'cal', count: 3 },
      { ynabAccountId: 'acct-B', accountName: 'Max B', provider: 'max', count: 1 },
    ]);
  });

  it('aggregates multiple sessions belonging to the same account into one entry', () => {
    const sessions = [
      sessionOf({
        id: 's1',
        ynabAccountId: 'acct-A',
        ynabAccountName: 'Visa A',
        provider: 'visaCal',
        newTransactions: [candidate()],
      }),
      sessionOf({
        id: 's2',
        ynabAccountId: 'acct-A',
        ynabAccountName: 'Visa A',
        provider: 'visaCal',
        newTransactions: [candidate({ rowId: 'new-1' })],
        pendingUpdates: [pending()],
      }),
    ];
    const summaries = accountSummaries(sessions);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ ynabAccountId: 'acct-A', count: 3 });
  });
});

describe('withIgnoredRowRestored (Un-ignore)', () => {
  const base = () =>
    sessionOf({
      newTransactions: [candidate({ rowId: 'new-1' })],
      pendingUpdates: [],
      stats: { totalFetched: 3, matched: 0, pendingMatches: 0, new: 1, skipped: 0, ignored: 2 },
      ignoredRows: [
        { side: 'new', row: candidate({ rowId: 'new-2', reviewStatus: 'skipped' }) },
        { side: 'pending', row: pending({ rowId: 'upd-1', reviewStatus: 'skipped' }) },
      ],
    });

  it('moves a new row back as pending and keeps the counts honest', () => {
    const out = withIgnoredRowRestored(base(), 'new-2')!;
    expect(out.side).toBe('new');
    expect(out.session.newTransactions.map((r) => [r.rowId, r.reviewStatus])).toEqual([
      ['new-1', 'pending'],
      ['new-2', 'pending'],
    ]);
    expect(out.session.ignoredRows?.map((r) => r.row.rowId)).toEqual(['upd-1']);
    expect(out.session.stats).toMatchObject({ new: 2, pendingMatches: 0, ignored: 1 });
  });

  it('moves a pending-side row back into pendingUpdates', () => {
    const out = withIgnoredRowRestored(base(), 'upd-1')!;
    expect(out.side).toBe('pending');
    expect(out.session.pendingUpdates.map((r) => r.rowId)).toEqual(['upd-1']);
    expect(out.session.stats).toMatchObject({ pendingMatches: 1, ignored: 1 });
  });

  it('never mutates its input', () => {
    const input = base();
    const snapshot = JSON.stringify(input);
    withIgnoredRowRestored(input, 'new-2');
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it('answers null for a row that is not ignored', () => {
    expect(withIgnoredRowRestored(base(), 'new-1')).toBeNull();
    expect(withIgnoredRowRestored(sessionOf(), 'new-2')).toBeNull();
  });
});

describe('withRowUnIgnored: Un-ignore, which revives the row only in an open review', () => {
  const base = (status: SyncSessionStatus) =>
    sessionOf({
      status,
      newTransactions: [candidate({ rowId: 'new-1', reviewStatus: 'imported' })],
      pendingUpdates: [],
      stats: { totalFetched: 3, matched: 0, pendingMatches: 0, new: 1, skipped: 0, ignored: 2 },
      ignoredRows: [
        { side: 'new', row: candidate({ rowId: 'new-2', reviewStatus: 'skipped' }) },
        { side: 'pending', row: pending({ rowId: 'upd-1', reviewStatus: 'skipped' }) },
      ],
    });

  it.each(['pending_review', 'partially_imported'] as const)(
    'in a %s review, moves the row back as pending (the same move as withIgnoredRowRestored)',
    (status) => {
      const out = withRowUnIgnored(base(status), 'new-2')!;
      expect(out.inReview).toBe(true);
      expect(out.side).toBe('new');
      expect(out.session).toEqual(withIgnoredRowRestored(base(status), 'new-2')!.session);
    }
  );

  it.each(['imported', 'closed'] as const)(
    'in a %s review, drops it from the ignored list and does not revive it there',
    (status) => {
      const out = withRowUnIgnored(base(status), 'upd-1')!;
      expect(out.inReview).toBe(false);
      expect(out.side).toBe('pending');
      expect(out.session.pendingUpdates).toEqual([]);
      expect(out.session.newTransactions.map((r) => [r.rowId, r.reviewStatus])).toEqual([
        ['new-1', 'imported'],
      ]);
      expect(out.session.ignoredRows?.map((r) => r.row.rowId)).toEqual(['new-2']);
      expect(out.session.stats).toMatchObject({ new: 1, pendingMatches: 0, ignored: 1 });
    }
  );

  it('never mutates its input, and answers null for a row that is not ignored', () => {
    const input = base('closed');
    const snapshot = JSON.stringify(input);
    withRowUnIgnored(input, 'new-2');
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(withRowUnIgnored(input, 'new-1')).toBeNull();
  });
});
