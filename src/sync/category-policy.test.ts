import {
  isInflowOnlyCategory,
  isUnassignableInternalCategory,
  categoryAllowedForAmount,
  selectableCategories,
  pickDirectionalCategory,
  findCategoryFullNameById,
  disallowedCategoryName,
  incomeOnlyMessage,
  sanitizeSessionCategories,
} from './category-policy.js';
import {
  candidateRow,
  pendingRow,
  session as sharedSession,
  splitLine,
  RTA_ID,
  RTA_NAME,
  policyCategories,
} from './test-support/index.js';
import type {
  PayeeCategoryMapping,
  SplitLine,
  SyncSession,
  SyncSessionCandidate,
  SyncSessionCategory,
  SyncSessionPendingUpdate,
} from './types.js';

const RTA = RTA_NAME;

const CATEGORIES = policyCategories();

describe('isInflowOnlyCategory', () => {
  it('matches the bare name and the "Group / Name" fullName', () => {
    expect(isInflowOnlyCategory(RTA)).toBe(true);
    expect(isInflowOnlyCategory(`Internal Master Category / ${RTA}`)).toBe(true);
  });

  it('is case- and whitespace-insensitive', () => {
    expect(isInflowOnlyCategory('  inflow: READY to assign ')).toBe(true);
  });

  it('matches YNAB\'s older "Inflow: To be Budgeted" naming', () => {
    expect(isInflowOnlyCategory('Inflow: To be Budgeted')).toBe(true);
  });

  it('does NOT match a bare "Ready to Assign" / "To be Budgeted" a user could name themselves', () => {
    // Only the `Inflow:`-qualified internal names count. A real budget category called
    // "To Be Budgeted" would otherwise be greyed out on every expense for no reason.
    expect(isInflowOnlyCategory('To be Budgeted')).toBe(false);
    expect(isInflowOnlyCategory('Savings / Ready to Assign')).toBe(false);
  });

  it('ignores the internal leaf name when it sits under a real group', () => {
    expect(isInflowOnlyCategory('Income / Inflow: Ready to Assign')).toBe(false);
    expect(isUnassignableInternalCategory('My Stuff / Uncategorized')).toBe(false);
  });

  it('does not match ordinary categories', () => {
    expect(isInflowOnlyCategory('🍎 Groceries')).toBe(false);
    expect(isInflowOnlyCategory('Variable Expenses / 🍎 Groceries')).toBe(false);
    // A user category that merely mentions income is NOT the internal one.
    expect(isInflowOnlyCategory('Extra Income')).toBe(false);
  });

  it('is false for an empty/missing name', () => {
    expect(isInflowOnlyCategory('')).toBe(false);
  });
});

describe('isUnassignableInternalCategory', () => {
  it('matches YNAB internals that cannot be assigned at all', () => {
    expect(isUnassignableInternalCategory('Uncategorized')).toBe(true);
    expect(isUnassignableInternalCategory('Deferred Income SubCategory')).toBe(true);
    expect(
      isUnassignableInternalCategory('Internal Master Category / Deferred Income SubCategory')
    ).toBe(true);
  });

  it('does NOT match Inflow: Ready to Assign (assignable on inflows)', () => {
    expect(isUnassignableInternalCategory(RTA)).toBe(false);
  });

  it('does not match ordinary categories', () => {
    expect(isUnassignableInternalCategory('🍎 Groceries')).toBe(false);
  });
});

describe('categoryAllowedForAmount', () => {
  it('rejects an income-only category on an outflow', () => {
    expect(categoryAllowedForAmount(RTA, -120)).toBe(false);
    expect(categoryAllowedForAmount(`Internal Master Category / ${RTA}`, -1873.64)).toBe(false);
  });

  it('allows an income-only category on an inflow', () => {
    expect(categoryAllowedForAmount(RTA, 3000)).toBe(true);
  });

  it('allows an income-only category on a zero amount (not an outflow)', () => {
    expect(categoryAllowedForAmount(RTA, 0)).toBe(true);
  });

  it('rejects unassignable internals regardless of sign', () => {
    expect(categoryAllowedForAmount('Uncategorized', 100)).toBe(false);
    expect(categoryAllowedForAmount('Uncategorized', -100)).toBe(false);
  });

  it('allows ordinary categories in both directions (refunds keep their expense category)', () => {
    expect(categoryAllowedForAmount('🍎 Groceries', -100)).toBe(true);
    expect(categoryAllowedForAmount('🍎 Groceries', 100)).toBe(true);
  });
});

describe('selectableCategories', () => {
  it('drops unassignable internals but keeps Inflow: Ready to Assign', () => {
    const result = selectableCategories(CATEGORIES);
    const internal = result.find((g) => g.groupName === 'Internal Master Category');
    expect(internal?.categories.map((c) => c.id)).toEqual([RTA_ID]);
  });

  it('leaves ordinary groups untouched', () => {
    const result = selectableCategories(CATEGORIES);
    expect(result.find((g) => g.groupId === 'var')?.categories).toHaveLength(1);
  });

  it('drops a group that becomes empty', () => {
    const onlyInternals: SyncSessionCategory[] = [
      {
        groupId: 'internal',
        groupName: 'Internal Master Category',
        categories: [
          {
            id: 'uncat',
            name: 'Uncategorized',
            fullName: 'Internal Master Category / Uncategorized',
          },
        ],
      },
    ];
    expect(selectableCategories(onlyInternals)).toEqual([]);
  });
});

describe('findCategoryFullNameById', () => {
  it('finds a category by id across groups, group-qualified', () => {
    expect(findCategoryFullNameById(RTA_ID, CATEGORIES)).toBe(`Internal Master Category / ${RTA}`);
  });

  it('returns null for an unknown or null id', () => {
    expect(findCategoryFullNameById('nope', CATEGORIES)).toBeNull();
    expect(findCategoryFullNameById(null, CATEGORIES)).toBeNull();
  });
});

describe('disallowedCategoryName — the ID decides, not the label', () => {
  // categoryId is what reaches YNAB; categoryName is a display label nothing cross-validates
  // against it (the row PATCH route writes the two independently).
  it('catches an income-only ID hiding behind an innocent name on an expense', () => {
    expect(
      disallowedCategoryName({ categoryId: RTA_ID, categoryName: '🍎 Groceries' }, -120, CATEGORIES)
    ).toBe(`Internal Master Category / ${RTA}`);
  });

  it('does NOT flag a good ID carrying a bad name — the valid category survives', () => {
    expect(
      disallowedCategoryName({ categoryId: 'groceries', categoryName: RTA }, -120, CATEGORIES)
    ).toBeNull();
  });

  it('falls back to the row name when the snapshot does not know the id', () => {
    expect(
      disallowedCategoryName({ categoryId: 'gone', categoryName: RTA }, -120, CATEGORIES)
    ).toBe(RTA);
  });

  it('permits a row whose id resolves nowhere and carries no name', () => {
    expect(disallowedCategoryName({ categoryId: 'gone', categoryName: null }, -120, [])).toBeNull();
  });

  it('permits an income-only category on an inflow, and any row without a category', () => {
    expect(
      disallowedCategoryName({ categoryId: RTA_ID, categoryName: RTA }, 3000, CATEGORIES)
    ).toBeNull();
    expect(disallowedCategoryName({ categoryId: null }, -120, CATEGORIES)).toBeNull();
  });
});

describe('incomeOnlyMessage', () => {
  it('pins the plain-category wording (row PATCH route)', () => {
    expect(incomeOnlyMessage(RTA)).toBe(
      `"${RTA}" is income-only — a negative transaction cannot use it. Pick another category.`
    );
  });

  it('pins the split-aware wording (import route)', () => {
    expect(incomeOnlyMessage(RTA, { splitLines: true })).toBe(
      `"${RTA}" is income-only — a negative transaction (or a split line of one) cannot use it. Pick another category.`
    );
  });
});

describe('pickDirectionalCategory', () => {
  // The reported case: "bit" is mostly inflows (Ready to Assign) but also has outflows.
  const bit: PayeeCategoryMapping = {
    payeeName: 'bit',
    originalPayeeName: 'bit',
    categoryId: RTA_ID,
    categoryName: RTA,
    count: 26,
    outflow: { categoryId: 'var', categoryName: 'Variable Expenses', count: 4 },
    inflow: { categoryId: RTA_ID, categoryName: RTA, count: 26 },
  };

  it('without an amount, returns the overall winner (unchanged behavior)', () => {
    expect(pickDirectionalCategory(bit)).toMatchObject({
      categoryId: RTA_ID,
      count: 26,
      direction: 'any',
    });
  });

  it('picks the outflow bucket for a negative amount', () => {
    expect(pickDirectionalCategory(bit, -120)).toMatchObject({
      categoryId: 'var',
      categoryName: 'Variable Expenses',
      count: 4,
      direction: 'outflow',
    });
  });

  it('picks the inflow bucket for a positive amount', () => {
    expect(pickDirectionalCategory(bit, 3000)).toMatchObject({
      categoryId: RTA_ID,
      direction: 'inflow',
    });
  });

  it('falls back to the overall winner when the direction bucket is missing and allowed', () => {
    const groceriesOnly: PayeeCategoryMapping = {
      payeeName: 'shufersal',
      originalPayeeName: 'Shufersal',
      categoryId: 'groceries',
      categoryName: '🍎 Groceries',
      count: 9,
    };
    expect(pickDirectionalCategory(groceriesOnly, -50)).toMatchObject({
      categoryId: 'groceries',
      direction: 'any',
    });
  });

  it('returns null when the only candidate is income-only and the amount is an outflow', () => {
    // "ישראכרט": 4 inflow-side uses, no outflow history at all.
    const inflowOnlyHistory: PayeeCategoryMapping = {
      payeeName: 'ישראכרט',
      originalPayeeName: 'ישראכרט',
      categoryId: RTA_ID,
      categoryName: RTA,
      count: 4,
      inflow: { categoryId: RTA_ID, categoryName: RTA, count: 4 },
    };
    expect(pickDirectionalCategory(inflowOnlyHistory, -1873.64)).toBeNull();
  });

  it('returns null when the overall winner is unassignable, whatever the sign', () => {
    const uncategorized: PayeeCategoryMapping = {
      payeeName: 'mystery',
      originalPayeeName: 'Mystery',
      categoryId: 'uncat',
      categoryName: 'Uncategorized',
      count: 3,
    };
    expect(pickDirectionalCategory(uncategorized, -10)).toBeNull();
    expect(pickDirectionalCategory(uncategorized, 10)).toBeNull();
  });

  it('never returns a bucket that is itself disallowed for the amount', () => {
    // Defensive: a corrupt/legacy bucket claiming RTA on the outflow side.
    const corrupt: PayeeCategoryMapping = {
      payeeName: 'weird',
      originalPayeeName: 'Weird',
      categoryId: RTA_ID,
      categoryName: RTA,
      count: 2,
      outflow: { categoryId: RTA_ID, categoryName: RTA, count: 2 },
    };
    expect(pickDirectionalCategory(corrupt, -10)).toBeNull();
  });
});

function candidate(over: Partial<SyncSessionCandidate> = {}): SyncSessionCandidate {
  return candidateRow({
    provider: {
      date: '2026-07-20',
      amount: -1873.64,
      description: 'ישראכרט',
      identifier: 'x1',
      type: 'normal',
    },
    payeeName: 'ישראכרט',
    categorySuggestion: {
      categoryId: RTA_ID,
      categoryName: RTA,
      source: 'payee_history',
      confidence: 'high',
      reason: 'Previously used 4 time(s)',
    },
    categoryId: RTA_ID,
    categoryName: RTA,
    ...over,
  });
}

function pending(over: Partial<SyncSessionPendingUpdate> = {}): SyncSessionPendingUpdate {
  return pendingRow({
    provider: {
      date: '2026-07-20',
      amount: -120,
      description: 'bit',
      identifier: 'y1',
      type: 'normal',
    },
    ynabTransaction: {
      id: 'ynab-1',
      date: '2026-07-20',
      amount: -120000,
      payee_name: 'bit',
      memo: null,
      import_id: null,
      category_id: null,
      category_name: null,
      cleared: 'uncleared',
    },
    payeeName: 'bit',
    categoryId: RTA_ID,
    categoryName: RTA,
    ...over,
  });
}

function session(over: Partial<SyncSession> = {}): SyncSession {
  return sharedSession({
    id: 's1',
    createdAt: '2026-07-25T10:07:00.000Z',
    provider: 'hapoalim',
    ynabAccountId: 'acct-1',
    ynabAccountName: 'Checking - Poalim',
    fetchDateRange: { start: '2026-06-25', end: '2026-07-25' },
    stats: { totalFetched: 1, matched: 0, pendingMatches: 1, new: 1, skipped: 0 },
    newTransactions: [candidate()],
    pendingUpdates: [pending()],
    categories: CATEGORIES,
    ...over,
  });
}

describe('sanitizeSessionCategories', () => {
  it('clears an income-only category pre-filled on an outflow row', () => {
    const s = session();
    expect(sanitizeSessionCategories(s)).toBe(2);
    expect(s.newTransactions[0]).toMatchObject({
      categoryId: null,
      categoryName: null,
      categorySuggestion: null,
    });
    expect(s.pendingUpdates[0]).toMatchObject({ categoryId: null, categoryName: null });
  });

  it('leaves an income-only category on an inflow row alone', () => {
    const s = session({
      newTransactions: [
        candidate({
          provider: {
            date: '2026-07-20',
            amount: 3000,
            description: 'BIT',
            identifier: 'z1',
            type: 'normal',
          },
        }),
      ],
      pendingUpdates: [],
    });
    expect(sanitizeSessionCategories(s)).toBe(0);
    expect(s.newTransactions[0]!.categoryId).toBe(RTA_ID);
  });

  it('leaves ordinary categories alone in both directions', () => {
    const s = session({
      newTransactions: [
        candidate({
          categoryId: 'groceries',
          categoryName: '🍎 Groceries',
          categorySuggestion: {
            categoryId: 'groceries',
            categoryName: '🍎 Groceries',
            source: 'payee_history',
            confidence: 'high',
            reason: 'Previously used 9 time(s)',
          },
        }),
      ],
      pendingUpdates: [],
    });
    expect(sanitizeSessionCategories(s)).toBe(0);
    expect(s.newTransactions[0]!.categoryId).toBe('groceries');
  });

  it('clears only the suggestion when the row itself has no category', () => {
    const s = session({
      newTransactions: [candidate({ categoryId: null, categoryName: null })],
      pendingUpdates: [],
    });
    expect(sanitizeSessionCategories(s)).toBe(1);
    expect(s.newTransactions[0]!.categorySuggestion).toBeNull();
  });

  it('demotes an APPROVED row back to pending when it clears its category', () => {
    // Otherwise the row still claims to be ready to import while `rowIsApprovable` says it
    // isn't — the import route drops it before its own guard runs, so the user gets
    // "created 0" with no error and the session closes as done.
    const s = session({
      newTransactions: [candidate({ reviewStatus: 'approved' })],
      pendingUpdates: [],
    });

    expect(sanitizeSessionCategories(s)).toBe(1);
    expect(s.newTransactions[0]!.reviewStatus).toBe('pending');
  });

  it('leaves the status alone when only the suggestion was disallowed', () => {
    const s = session({
      newTransactions: [
        candidate({
          reviewStatus: 'approved',
          categoryId: 'groceries',
          categoryName: '🍎 Groceries',
        }),
      ],
      pendingUpdates: [],
    });

    expect(sanitizeSessionCategories(s)).toBe(1);
    expect(s.newTransactions[0]!.reviewStatus).toBe('approved');
    expect(s.newTransactions[0]!.categoryId).toBe('groceries');
  });

  it('never touches an already-imported row (its YNAB state is history)', () => {
    const s = session({
      newTransactions: [candidate({ reviewStatus: 'imported' })],
      pendingUpdates: [],
    });
    expect(sanitizeSessionCategories(s)).toBe(0);
    expect(s.newTransactions[0]!.categoryId).toBe(RTA_ID);
  });

  it('resolves a category by ID when the row stored a stale/blank name', () => {
    const s = session({
      newTransactions: [candidate({ categoryName: null })],
      pendingUpdates: [],
    });
    expect(sanitizeSessionCategories(s)).toBe(1);
    expect(s.newTransactions[0]!.categoryId).toBeNull();
  });

  describe('split lines', () => {
    // sanitizeSessionCategories doesn't validate balance — only whether each line's category is
    // allowed for the ROW's sign (both `candidate()` and `pending()` default to an outflow).
    // sanitizeSessionCategories mutates rows (incl. their split lines) IN PLACE, per its own doc
    // comment — a FACTORY, not a shared array, so each test gets its own fresh line objects.
    const outflowLines = (): SplitLine[] => [
      splitLine({
        lineId: 'sl-1',
        amount: -110000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
      }),
      splitLine({ lineId: 'sl-2', amount: 10000, categoryId: RTA_ID, categoryName: RTA }),
    ];

    it('clears an income-only category on a split line of an outflow row and demotes the approved row', () => {
      const s = session({
        newTransactions: [
          candidate({
            reviewStatus: 'approved',
            categoryId: null,
            categoryName: null,
            categorySuggestion: null,
            splitLines: outflowLines(),
          }),
        ],
        pendingUpdates: [],
      });

      expect(sanitizeSessionCategories(s)).toBe(1);
      const lines = s.newTransactions[0]!.splitLines!;
      expect(lines[1]!.categoryId).toBeNull();
      expect(lines[1]!.categoryName).toBeNull();
      expect(lines[0]!.categoryId).toBe('groceries');
      expect(s.newTransactions[0]!.reviewStatus).toBe('pending');
    });

    it('leaves an ordinary split alone', () => {
      const s = session({
        newTransactions: [
          candidate({
            categoryId: null,
            categoryName: null,
            categorySuggestion: null,
            splitLines: [
              splitLine({
                lineId: 'sl-1',
                amount: -60000,
                categoryId: 'groceries',
                categoryName: '🍎 Groceries',
              }),
              splitLine({
                lineId: 'sl-2',
                amount: -40000,
                categoryId: 'groceries',
                categoryName: '🍎 Groceries',
              }),
            ],
          }),
        ],
        pendingUpdates: [],
      });

      expect(sanitizeSessionCategories(s)).toBe(0);
      const lines = s.newTransactions[0]!.splitLines!;
      expect(lines[0]!.categoryId).toBe('groceries');
      expect(lines[1]!.categoryId).toBe('groceries');
    });

    it("never touches an already-imported row's split lines", () => {
      const s = session({
        newTransactions: [
          candidate({
            reviewStatus: 'imported',
            categoryId: null,
            categoryName: null,
            splitLines: outflowLines(),
          }),
        ],
        pendingUpdates: [],
      });

      expect(sanitizeSessionCategories(s)).toBe(0);
      expect(s.newTransactions[0]!.splitLines![1]!.categoryId).toBe(RTA_ID);
    });

    it("applies the same rule to a pending row's split lines", () => {
      const s = session({
        newTransactions: [],
        pendingUpdates: [
          pending({
            categoryId: null,
            categoryName: null,
            splitLines: outflowLines(),
          }),
        ],
      });

      expect(sanitizeSessionCategories(s)).toBe(1);
      expect(s.pendingUpdates[0]!.splitLines![1]!.categoryId).toBeNull();
    });
  });
});
