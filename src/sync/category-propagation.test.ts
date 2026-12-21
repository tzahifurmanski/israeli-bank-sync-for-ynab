import {
  buildPropagationSource,
  buildPropagationTargets,
  bulkCategoryFor,
  holdsPropagatedFill,
  isFillTarget,
  isSiblingRow,
  propagationUpdate,
  type PropagationSession,
  type PropagationSource,
} from './category-propagation.js';
import { candidateRow, pendingRow } from './test-support/index.js';
import type {
  ProviderTransaction,
  SyncSessionCandidate,
  SyncSessionCategory,
  SyncSessionPendingUpdate,
} from './types.js';

// ── Fixture factories ────────────────────────────────────────────────────────

// This file's own default payee/description ("בי דראגסטורס 4412") is shared between `candidate`
// and `pending` and reused (bare) across most tests below — sibling-row matching is
// description/payee-equality-driven, so that shared text is load-bearing, not cosmetic.
function candidate(over: Partial<SyncSessionCandidate> = {}): SyncSessionCandidate {
  return candidateRow({
    provider: {
      date: '2026-02-01',
      amount: -100,
      description: 'בי דראגסטורס 4412',
      type: 'normal',
    },
    payeeName: 'בי דראגסטורס 4412',
    ...over,
  });
}

function pending(over: Partial<SyncSessionPendingUpdate> = {}): SyncSessionPendingUpdate {
  return pendingRow({
    provider: { date: '2026-02-02', amount: -50, description: 'בי דראגסטורס 4412', type: 'normal' },
    ynabTransaction: {
      id: 'y1',
      date: '2026-02-02',
      amount: -50000,
      payee_name: null,
      memo: null,
      import_id: null,
    },
    payeeName: 'בי דראגסטורס 4412',
    ...over,
  });
}

const RTA_FULL = 'Internal Master Category / Inflow: Ready to Assign';

const CATEGORIES: SyncSessionCategory[] = [
  {
    groupName: 'Everyday',
    groupId: 'grp-1',
    categories: [
      { id: 'cat-groceries', name: 'Groceries', fullName: '🍎 Groceries' },
      { id: 'cat-fuel', name: 'Fuel', fullName: '🚗 Fuel' },
      // A user's OWN category that happens to share YNAB's internal placeholder name.
      { id: 'cat-mine-uncat', name: 'Uncategorized', fullName: 'Everyday / Uncategorized' },
    ],
  },
  {
    // `mapCategories` keeps this group in the snapshot — Ready to Assign is legitimate on an
    // inflow row, so the picker shows it (disabled on expenses) rather than hiding it.
    groupName: 'Internal Master Category',
    groupId: 'grp-internal',
    categories: [
      { id: 'cat-rta', name: 'Inflow: Ready to Assign', fullName: RTA_FULL },
      {
        id: 'cat-uncat',
        name: 'Uncategorized',
        fullName: 'Internal Master Category / Uncategorized',
      },
    ],
  },
];

function session(over: Partial<PropagationSession> = {}): PropagationSession {
  return {
    id: 'sess-a',
    categories: CATEGORIES,
    newTransactions: [],
    pendingUpdates: [],
    ...over,
  };
}

/** The row the user categorized + approved: same description, now with a category. */
function approvedRow(over: Partial<SyncSessionCandidate> = {}): SyncSessionCandidate {
  return candidate({
    rowId: 'new-3',
    categoryId: 'cat-groceries',
    categoryName: '🍎 Groceries',
    reviewStatus: 'approved',
    ...over,
  });
}

function sourceOf(row = approvedRow(), sessionId = 'sess-a'): PropagationSource {
  const src = buildPropagationSource(sessionId, row, CATEGORIES);
  if (!src) throw new Error('fixture row should produce a source');
  return src;
}

// ── buildPropagationSource ───────────────────────────────────────────────────

describe('buildPropagationSource', () => {
  it('captures the description, payee and category of the approved row', () => {
    expect(buildPropagationSource('sess-a', approvedRow(), CATEGORIES)).toEqual({
      sessionId: 'sess-a',
      rowId: 'new-3',
      description: 'בי דראגסטורס 4412',
      payeeName: 'בי דראגסטורס 4412',
      payeeSource: undefined,
      categoryId: 'cat-groceries',
      categoryName: '🍎 Groceries',
    });
  });

  it('carries payeeSource through so the rule guard can see it', () => {
    const src = buildPropagationSource('sess-a', approvedRow({ payeeSource: 'rule' }), CATEGORIES);
    expect(src?.payeeSource).toBe('rule');
  });

  it('works for a pending-update row too', () => {
    const src = buildPropagationSource(
      'sess-a',
      pending({ categoryId: 'cat-fuel', categoryName: '🚗 Fuel', reviewStatus: 'approved' }),
      CATEGORIES
    );
    expect(src).toMatchObject({ rowId: 'upd-1', categoryId: 'cat-fuel' });
  });

  it('returns null for an uncategorized row (nothing to propagate)', () => {
    expect(buildPropagationSource('sess-a', candidate(), CATEGORIES)).toBeNull();
  });

  it('returns null when the category name is missing (cannot re-resolve cross-session)', () => {
    expect(
      buildPropagationSource('sess-a', approvedRow({ categoryName: null }), CATEGORIES)
    ).toBeNull();
  });

  it('returns null for a transfer row (transfers carry no category)', () => {
    expect(
      buildPropagationSource(
        'sess-a',
        approvedRow({ transferPayeeId: 'xfer-1', categoryId: null, categoryName: null }),
        CATEGORIES
      )
    ).toBeNull();
  });

  // `categoryId` is what reaches YNAB; `categoryName` is a display label nothing
  // cross-validates against it (the AI response and the row PATCH route each write the two
  // independently). Resolving id-first is what stops a mislabelled row from laundering an
  // income-only id past the policy check.
  it('resolves the category NAME from the id, not from the row label', () => {
    const mislabelled = approvedRow({ categoryId: 'cat-rta', categoryName: '🍎 Groceries' });
    expect(buildPropagationSource('sess-a', mislabelled, CATEGORIES)).toMatchObject({
      categoryId: 'cat-rta',
      categoryName: RTA_FULL,
    });
  });

  it('falls back to the row label for an id the snapshot does not know', () => {
    const unknown = approvedRow({ categoryId: 'cat-elsewhere', categoryName: '🍎 Groceries' });
    expect(buildPropagationSource('sess-a', unknown, CATEGORIES)).toMatchObject({
      categoryName: '🍎 Groceries',
    });
  });

  // A user's own category legitimately named "Uncategorized" resolves to its group-qualified
  // fullName, so only YNAB's internal placeholder is refused.
  it('refuses YNABs internal Uncategorized but not a users own', () => {
    const internal = approvedRow({ categoryId: 'cat-uncat', categoryName: 'Uncategorized' });
    expect(buildPropagationSource('sess-a', internal, CATEGORIES)).toBeNull();

    const mine = approvedRow({ categoryId: 'cat-mine-uncat', categoryName: 'Uncategorized' });
    expect(buildPropagationSource('sess-a', mine, CATEGORIES)).toMatchObject({
      categoryName: 'Everyday / Uncategorized',
    });
  });
});

// ── isSiblingRow ─────────────────────────────────────────────────────────────

describe('isSiblingRow', () => {
  const source = sourceOf();

  it('matches a row with the same bank description', () => {
    expect(isSiblingRow(source, candidate({ rowId: 'new-1' }), 'sess-a')).toBe(true);
  });

  it('matches a row with the same payee name but a different description', () => {
    const renamedSource = sourceOf(approvedRow({ payeeName: 'BE' }));
    const row = candidate({
      rowId: 'new-4',
      provider: {
        date: '2026-02-04',
        amount: -20,
        description: 'בי דראגסטורס תל אביב',
        type: 'normal',
      },
      payeeName: 'BE',
    });
    expect(isSiblingRow(renamedSource, row, 'sess-a')).toBe(true);
  });

  it('still matches un-renamed rows by description after the source was renamed', () => {
    const renamedSource = sourceOf(approvedRow({ payeeName: 'BE' }));
    expect(isSiblingRow(renamedSource, candidate({ rowId: 'new-1' }), 'sess-a')).toBe(true);
  });

  it('normalizes case, whitespace and company suffixes on both arms', () => {
    const src = sourceOf(
      approvedRow({
        payeeName: 'Shufersal  LTD',
        provider: {
          date: '2026-02-01',
          amount: -100,
          description: 'X',
          type: 'normal',
        },
      })
    );
    const row = candidate({ rowId: 'new-9', payeeName: 'shufersal ltd.' });
    expect(isSiblingRow(src, row, 'sess-a')).toBe(true);
  });

  it('does not match an unrelated payee', () => {
    const row = candidate({
      rowId: 'new-5',
      provider: { date: '2026-02-05', amount: -30, description: 'סופר פארם', type: 'normal' },
      payeeName: 'סופר פארם',
    });
    expect(isSiblingRow(source, row, 'sess-a')).toBe(false);
  });

  it('excludes the source row itself', () => {
    expect(isSiblingRow(source, approvedRow(), 'sess-a')).toBe(false);
  });

  it('matches a row with the same rowId in a DIFFERENT session', () => {
    // rowIds are session-local: `new-3` in session B is a different transaction.
    expect(isSiblingRow(source, candidate({ rowId: 'new-3' }), 'sess-b')).toBe(true);
  });

  it('excludes rows that already have a category', () => {
    const row = candidate({ rowId: 'new-6', categoryId: 'cat-fuel', categoryName: '🚗 Fuel' });
    expect(isSiblingRow(source, row, 'sess-a')).toBe(false);
  });

  describe('re-spreading over an earlier fill', () => {
    /** A row still holding what an earlier propagation wrote: category + matching suggestion. */
    function filled(over: Partial<SyncSessionCandidate> = {}): SyncSessionCandidate {
      return candidate({
        rowId: 'new-20',
        categoryId: 'cat-fuel',
        categoryName: '🚗 Fuel',
        categorySuggestion: {
          categoryId: 'cat-fuel',
          categoryName: '🚗 Fuel',
          source: 'session_learned',
          confidence: 'medium',
          reason: 'Same payee as "x", categorized earlier in this review',
        },
        ...over,
      });
    }

    it('replaces an untouched fill of a different category (the person changed their pick)', () => {
      expect(holdsPropagatedFill(filled())).toBe(true);
      expect(isSiblingRow(source, filled(), 'sess-a')).toBe(true);
    });

    it('never replaces a category the person picked over a fill (chip "Manual")', () => {
      const repicked = filled({
        categoryId: 'cat-mine-uncat',
        categoryName: 'Everyday / Uncategorized',
      });
      expect(holdsPropagatedFill(repicked)).toBe(false);
      expect(isSiblingRow(source, repicked, 'sess-a')).toBe(false);
    });

    it('never replaces a category from another source (history, an agent)', () => {
      const fromHistory = filled({
        categorySuggestion: {
          categoryId: 'cat-fuel',
          categoryName: '🚗 Fuel',
          source: 'payee_history',
          confidence: 'low',
          reason: 'history',
        },
      });
      expect(isSiblingRow(source, fromHistory, 'sess-a')).toBe(false);
    });

    it('skips a fill that already holds the source category (nothing to write)', () => {
      const same = filled({
        categoryId: 'cat-groceries',
        categoryName: '🍎 Groceries',
        categorySuggestion: {
          categoryId: 'cat-groceries',
          categoryName: '🍎 Groceries',
          source: 'session_learned',
          confidence: 'medium',
          reason: 'r',
        },
      });
      expect(isFillTarget(source, same, 'sess-a', 'cat-groceries')).toBe(false);
      expect(isFillTarget(source, filled(), 'sess-a', 'cat-groceries')).toBe(true);
      // …also in another session that holds it under its own id: compared to the resolved id.
      const otherIds: SyncSessionCategory[] = [
        {
          groupName: 'Everyday',
          groupId: 'grp-9',
          categories: [{ id: 'cat-groceries-B', name: 'Groceries', fullName: '🍎 Groceries' }],
        },
      ];
      const sameB = filled({
        categoryId: 'cat-groceries-B',
        categorySuggestion: {
          categoryId: 'cat-groceries-B',
          categoryName: '🍎 Groceries',
          source: 'session_learned',
          confidence: 'medium',
          reason: 'r',
        },
      });
      expect(
        buildPropagationTargets(source, [
          session({ id: 'sess-b', categories: otherIds, newTransactions: [sameB] }),
        ])
      ).toEqual([]);
    });

    it('never replaces an approved fill', () => {
      expect(isSiblingRow(source, filled({ reviewStatus: 'approved' }), 'sess-a')).toBe(false);
    });
  });

  it.each(['approved', 'skipped', 'imported'] as const)(
    'excludes rows whose review status is %s',
    (reviewStatus) => {
      expect(isSiblingRow(source, candidate({ rowId: 'new-7', reviewStatus }), 'sess-a')).toBe(
        false
      );
    }
  );

  it('excludes transfer rows', () => {
    const row = candidate({ rowId: 'new-8', transferPayeeId: 'xfer-9' });
    expect(isSiblingRow(source, row, 'sess-a')).toBe(false);
  });

  it('matches pending-update rows as well as new rows', () => {
    expect(isSiblingRow(source, pending(), 'sess-a')).toBe(true);
  });

  it('never matches on an empty payee name or description', () => {
    const blankSource = sourceOf(
      approvedRow({
        payeeName: '',
        provider: { date: '2026-02-01', amount: -100, description: '', type: 'normal' },
      })
    );
    const blankRow = candidate({
      rowId: 'new-10',
      payeeName: '',
      provider: { date: '2026-02-06', amount: -12, description: '', type: 'normal' },
    });
    expect(isSiblingRow(blankSource, blankRow, 'sess-a')).toBe(false);
  });

  describe('provider-rule guard', () => {
    // Provider rules rewrite a GENERIC description (all Hapoalim `לטובת:` transfers share
    // one) into a specific payee — matching those by description would fuse unrelated rows.
    const generic: ProviderTransaction = {
      date: '2026-02-10',
      amount: -500,
      description: 'העברה',
      type: 'normal',
    };

    it('does not match by description when the SOURCE payee came from a rule', () => {
      const ruleSource = sourceOf(
        approvedRow({ payeeName: 'השרברב', payeeSource: 'rule', provider: generic })
      );
      const row = candidate({ rowId: 'new-11', payeeName: 'חשמלאי', provider: generic });
      expect(isSiblingRow(ruleSource, row, 'sess-a')).toBe(false);
    });

    it('does not match by description when the TARGET payee came from a rule', () => {
      const plainSource = sourceOf(approvedRow({ payeeName: 'העברה', provider: generic }));
      const row = candidate({
        rowId: 'new-12',
        payeeName: 'חשמלאי',
        payeeSource: 'rule',
        provider: generic,
      });
      expect(isSiblingRow(plainSource, row, 'sess-a')).toBe(false);
    });

    it('still matches rule-named rows by PAYEE name', () => {
      const ruleSource = sourceOf(
        approvedRow({ payeeName: 'השרברב', payeeSource: 'rule', provider: generic })
      );
      const row = candidate({
        rowId: 'new-13',
        payeeName: 'השרברב',
        payeeSource: 'rule',
        provider: { ...generic, date: '2026-03-10' },
      });
      expect(isSiblingRow(ruleSource, row, 'sess-a')).toBe(true);
    });
  });

  // Matching is sign-blind — a refund and the purchase it reverses share a payee — so the
  // category policy has to be consulted per row. See `src/sync/category-policy.ts`.
  describe('category policy', () => {
    /**
     * A source carrying Ready to Assign — what the user gets by categorizing a REFUND, where
     * RTA is legal. The row's own positive amount is scenery: `isSiblingRow` reads only the
     * source's CATEGORY and the target row's amount, which is the whole point (matching is
     * sign-blind, so each target has to be judged on its own sign).
     */
    const refundSource = sourceOf(
      approvedRow({
        provider: {
          date: '2026-02-05',
          amount: 250,
          description: 'בי דראגסטורס 4412',
          type: 'normal',
        },
        categoryId: 'cat-rta',
        categoryName: RTA_FULL,
      })
    );

    it('does NOT spread an income-only category onto the merchant expense rows', () => {
      expect(isSiblingRow(refundSource, candidate({ rowId: 'new-1' }), 'sess-a')).toBe(false);
    });

    it('does NOT spread it onto a pending-update expense row either', () => {
      expect(isSiblingRow(refundSource, pending(), 'sess-a')).toBe(false);
    });

    // The label is not the authority. A row can carry {id: RTA, name: "🍎 Groceries"} — the AI
    // route writes id and name independently, and every id-first check upstream waves it
    // through on an INFLOW row, where RTA really is legal. Judging the label here would
    // launder that id onto the merchant's expense rows.
    it('does NOT spread a MISLABELLED income-only category onto an expense row', () => {
      const mislabelled = sourceOf(
        approvedRow({
          provider: {
            date: '2026-02-05',
            amount: 250,
            description: 'בי דראגסטורס 4412',
            type: 'normal',
          },
          categoryId: 'cat-rta',
          categoryName: '🍎 Groceries',
        })
      );
      expect(isSiblingRow(mislabelled, candidate({ rowId: 'new-1' }), 'sess-a')).toBe(false);
    });

    it('still spreads it to another INFLOW row, where it is legal', () => {
      const anotherRefund = candidate({
        rowId: 'new-2',
        provider: {
          date: '2026-03-05',
          amount: 90,
          description: 'בי דראגסטורס 4412',
          type: 'normal',
        },
      });
      expect(isSiblingRow(refundSource, anotherRefund, 'sess-a')).toBe(true);
    });

    // The deliberate asymmetry in category-policy: only income-only categories are
    // sign-restricted, because a refund belongs on the expense category it reverses.
    it('spreads an ORDINARY category in both directions', () => {
      const refundRow = candidate({
        rowId: 'new-2',
        provider: {
          date: '2026-03-05',
          amount: 90,
          description: 'בי דראגסטורס 4412',
          type: 'normal',
        },
      });
      expect(isSiblingRow(source, refundRow, 'sess-a')).toBe(true);
      expect(isSiblingRow(source, candidate({ rowId: 'new-1' }), 'sess-a')).toBe(true);
    });

    it('never builds a source from an unassignable internal category', () => {
      const row = approvedRow({
        categoryId: 'cat-uncat',
        categoryName: 'Internal Master Category / Uncategorized',
      });
      expect(buildPropagationSource('sess-a', row, CATEGORIES)).toBeNull();
    });
  });
});

// ── buildPropagationTargets ──────────────────────────────────────────────────

describe('buildPropagationTargets', () => {
  it('returns every eligible row across all loaded sessions', () => {
    const source = sourceOf();
    const targets = buildPropagationTargets(source, [
      session({
        newTransactions: [
          candidate({ rowId: 'new-1' }),
          approvedRow(),
          candidate({ rowId: 'new-2' }),
        ],
        pendingUpdates: [pending()],
      }),
      session({ id: 'sess-b', newTransactions: [candidate({ rowId: 'new-1' })] }),
    ]);

    expect(targets).toEqual([
      {
        sessionId: 'sess-a',
        rowId: 'new-1',
        categoryId: 'cat-groceries',
        categoryName: '🍎 Groceries',
      },
      {
        sessionId: 'sess-a',
        rowId: 'new-2',
        categoryId: 'cat-groceries',
        categoryName: '🍎 Groceries',
      },
      {
        sessionId: 'sess-a',
        rowId: 'upd-1',
        categoryId: 'cat-groceries',
        categoryName: '🍎 Groceries',
      },
      {
        sessionId: 'sess-b',
        rowId: 'new-1',
        categoryId: 'cat-groceries',
        categoryName: '🍎 Groceries',
      },
    ]);
  });

  it('returns an empty list when nothing matches', () => {
    const targets = buildPropagationTargets(sourceOf(), [
      session({
        newTransactions: [
          candidate({
            rowId: 'new-1',
            payeeName: 'סופר פארם',
            provider: { date: '2026-02-05', amount: -30, description: 'סופר פארם', type: 'normal' },
          }),
        ],
      }),
    ]);
    expect(targets).toEqual([]);
  });

  it('re-resolves the category by name when the id is unknown to a session', () => {
    // A session whose snapshot has the same category under a different id.
    const other: SyncSessionCategory[] = [
      {
        groupName: 'Everyday',
        groupId: 'grp-9',
        categories: [{ id: 'cat-groceries-B', name: 'Groceries', fullName: '🍎 Groceries' }],
      },
    ];
    const targets = buildPropagationTargets(sourceOf(), [
      session({
        id: 'sess-b',
        categories: other,
        newTransactions: [candidate({ rowId: 'new-1' })],
      }),
    ]);
    expect(targets).toEqual([
      {
        sessionId: 'sess-b',
        rowId: 'new-1',
        categoryId: 'cat-groceries-B',
        categoryName: '🍎 Groceries',
      },
    ]);
  });

  it('skips a session that knows neither the category id nor its name', () => {
    const unrelated: SyncSessionCategory[] = [
      {
        groupName: 'Other',
        groupId: 'grp-9',
        categories: [{ id: 'cat-other', name: 'Other', fullName: '📦 Other' }],
      },
    ];
    const targets = buildPropagationTargets(sourceOf(), [
      session({
        id: 'sess-b',
        categories: unrelated,
        newTransactions: [candidate({ rowId: 'new-1' })],
      }),
    ]);
    expect(targets).toEqual([]);
  });

  it('trusts the source category when a session has an empty category snapshot', () => {
    // Same reasoning as stripUnassignableCategories' empty-set no-op: an empty snapshot
    // means we cannot tell what is assignable, not that nothing is.
    const targets = buildPropagationTargets(sourceOf(), [
      session({ id: 'sess-b', categories: [], newTransactions: [candidate({ rowId: 'new-1' })] }),
    ]);
    expect(targets).toEqual([
      {
        sessionId: 'sess-b',
        rowId: 'new-1',
        categoryId: 'cat-groceries',
        categoryName: '🍎 Groceries',
      },
    ]);
  });
});

// ── propagationUpdate ────────────────────────────────────────────────────────

describe('propagationUpdate', () => {
  it('fills the category and stamps a medium-confidence session_learned suggestion', () => {
    const source = sourceOf();
    const [target] = buildPropagationTargets(source, [
      session({ newTransactions: [candidate({ rowId: 'new-1' })] }),
    ]);

    expect(propagationUpdate(source, target!)).toEqual({
      categoryId: 'cat-groceries',
      categoryName: '🍎 Groceries',
      categorySuggestion: {
        categoryId: 'cat-groceries',
        categoryName: '🍎 Groceries',
        source: 'session_learned',
        confidence: 'medium',
        reason: 'Same payee as "בי דראגסטורס 4412", categorized earlier in this review',
      },
    });
  });

  // A fuzzy name/description match is a weaker claim than YNAB-backed history, so a propagated
  // row must stay in the needs-review tab (predicate: no category OR confidence !== 'high')
  // instead of quietly leaving the queue. It is also what keeps "Approve All" honest — that
  // action approves every approvable pending row, propagated ones included.
  it('never claims high confidence — propagated rows stay in the needs-review queue', () => {
    const source = sourceOf();
    const [target] = buildPropagationTargets(source, [
      session({ newTransactions: [candidate({ rowId: 'new-1' })] }),
    ]);

    expect(propagationUpdate(source, target!).categorySuggestion.confidence).not.toBe('high');
  });

  it('uses the per-session re-resolved id, not the source id', () => {
    const source = sourceOf();
    const other: SyncSessionCategory[] = [
      {
        groupName: 'Everyday',
        groupId: 'grp-9',
        categories: [{ id: 'cat-groceries-B', name: 'Groceries', fullName: '🍎 Groceries' }],
      },
    ];
    const [target] = buildPropagationTargets(source, [
      session({
        id: 'sess-b',
        categories: other,
        newTransactions: [candidate({ rowId: 'new-1' })],
      }),
    ]);

    const update = propagationUpdate(source, target!);
    expect(update.categoryId).toBe('cat-groceries-B');
    expect(update.categorySuggestion.categoryId).toBe('cat-groceries-B');
  });
});

// ── bulkCategoryFor ──────────────────────────────────────────────────────────

describe('bulkCategoryFor', () => {
  const groceries = { categoryId: 'cat-groceries', categoryName: '🍎 Groceries' };

  it('gives a pending uncategorized row the category', () => {
    expect(bulkCategoryFor(candidate({ rowId: 'new-1' }), groceries, CATEGORIES)).toEqual(
      groceries
    );
  });

  it('overwrites a category the row already carries (the person chose these rows)', () => {
    const row = candidate({ rowId: 'new-1', categoryId: 'cat-fuel', categoryName: '🚗 Fuel' });
    expect(bulkCategoryFor(row, groceries, CATEGORIES)).toEqual(groceries);
  });

  it('works for a pending-update row', () => {
    expect(bulkCategoryFor(pending(), groceries, CATEGORIES)).toEqual(groceries);
  });

  it.each(['approved', 'skipped', 'imported'] as const)('skips a %s row', (reviewStatus) => {
    expect(bulkCategoryFor(candidate({ reviewStatus }), groceries, CATEGORIES)).toBeNull();
  });

  it('skips a transfer row', () => {
    expect(
      bulkCategoryFor(candidate({ transferPayeeId: 'xfer-1' }), groceries, CATEGORIES)
    ).toBeNull();
  });

  it('skips a row with a split', () => {
    const row = candidate({
      splitLines: [
        {
          lineId: 'sl-1',
          amount: -60000,
          categoryId: 'cat-groceries',
          categoryName: '🍎 Groceries',
          memo: null,
        },
        {
          lineId: 'sl-2',
          amount: -40000,
          categoryId: 'cat-fuel',
          categoryName: '🚗 Fuel',
          memo: null,
        },
      ],
    });
    expect(bulkCategoryFor(row, groceries, CATEGORIES)).toBeNull();
  });

  it('skips an update to an existing YNAB split (categoryLocked)', () => {
    expect(bulkCategoryFor(pending({ categoryLocked: true }), groceries, CATEGORIES)).toBeNull();
  });

  it('skips a row whose create may already have reached YNAB', () => {
    expect(
      bulkCategoryFor(candidate({ createOutcomeUnknown: true }), groceries, CATEGORIES)
    ).toBeNull();
  });

  it('never puts an income-only category on an outflow, whatever the label says', () => {
    const rta = { categoryId: 'cat-rta', categoryName: '🍎 Groceries' };
    expect(bulkCategoryFor(candidate(), rta, CATEGORIES)).toBeNull();
    const inflow = candidate({
      provider: { date: '2026-02-01', amount: 90, description: 'x', type: 'normal' },
    });
    expect(bulkCategoryFor(inflow, rta, CATEGORIES)).toEqual({
      categoryId: 'cat-rta',
      categoryName: RTA_FULL,
    });
  });

  it('refuses YNABs internal Uncategorized', () => {
    expect(
      bulkCategoryFor(
        candidate(),
        { categoryId: 'cat-uncat', categoryName: 'Uncategorized' },
        CATEGORIES
      )
    ).toBeNull();
  });

  it('re-resolves by name in a session that knows the category under another id', () => {
    const other: SyncSessionCategory[] = [
      {
        groupName: 'Everyday',
        groupId: 'grp-9',
        categories: [{ id: 'cat-groceries-B', name: 'Groceries', fullName: '🍎 Groceries' }],
      },
    ];
    expect(bulkCategoryFor(candidate(), groceries, other)).toEqual({
      categoryId: 'cat-groceries-B',
      categoryName: '🍎 Groceries',
    });
  });

  it('skips a row in a session that knows neither the id nor the name', () => {
    const unrelated: SyncSessionCategory[] = [
      {
        groupName: 'Other',
        groupId: 'grp-9',
        categories: [{ id: 'cat-other', name: 'Other', fullName: '📦 Other' }],
      },
    ];
    expect(bulkCategoryFor(candidate(), groceries, unrelated)).toBeNull();
  });
});
