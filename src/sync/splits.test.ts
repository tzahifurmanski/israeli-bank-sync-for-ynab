import {
  isSplitTransaction,
  isUnassignableCategory,
  isLockedSplit,
  splitRemainder,
  validateSplitLines,
  isCompleteSplit,
  applyRemainderTo,
  nextLineId,
  newSplitLine,
  toSaveSubtransactions,
  shapeToLines,
  buildSplitSuggestion,
  CLEAR_SPLIT,
  CLEAR_TRANSFER,
  CLEAR_CATEGORY,
  PENDING_SPLIT_CONVERSION_SUPPORTED,
} from './splits.js';
import { subTx, splitLine, RTA_ID, policyCategories } from './test-support/index.js';
import type { SplitLine, SplitShape } from './types.js';

// YNAB's real "Split" pseudo-category id, for realism in the legacy-fallback tests.
const SPLIT_ID = 'aa000005-0000-4000-8000-000000000005';

// Category snapshot for the income-only policy tests below.
const CATEGORIES = policyCategories();

// ── Shared table-builders (simplify-pass: these three positional signatures were each
// duplicated verbatim across two describes) ──────────────────────────────────────────────────

/** `(lineId, amount)` → categoryId 'c1' / categoryName 'Cat'. */
function mkLine(lineId: string, amount: number): SplitLine {
  return splitLine({ lineId, amount, categoryId: 'c1', categoryName: 'Cat' });
}

/** `(lineId, amount, categoryId = 'c1')` → categoryName follows categoryId (null when null). */
function mkLineCat(lineId: string, amount: number, categoryId: string | null = 'c1'): SplitLine {
  return splitLine({ lineId, amount, categoryId, categoryName: categoryId ? 'Cat' : null });
}

/** `(lineId)` → an uncategorized zero-amount line. */
function mkEmptyLine(lineId: string): SplitLine {
  return splitLine({ lineId, amount: 0, categoryId: null, categoryName: null });
}

/** The "Comms Co" Internet+Phone learned split shape, shared by `shapeToLines` and
 *  `buildSplitSuggestion` below. */
function shape(over: Partial<SplitShape> = {}): SplitShape {
  return {
    payeeName: 'comms co',
    originalPayeeName: 'Comms Co',
    lines: [
      { categoryId: 'c1', categoryName: 'Internet', amount: -173450, memo: null },
      { categoryId: 'c2', categoryName: 'Phone', amount: -17880, memo: 'monthly' },
    ],
    total: -191330,
    date: '2026-05-01',
    count: 3,
    ...over,
  };
}

describe('isSplitTransaction', () => {
  it('is true when subtransactions has at least one line', () => {
    expect(isSplitTransaction({ subtransactions: [subTx(), subTx({ id: 's2' })] })).toBe(true);
  });

  it('is false when subtransactions is an empty array', () => {
    expect(isSplitTransaction({ subtransactions: [] })).toBe(false);
  });

  it('is false when subtransactions is absent (the non-split shape)', () => {
    expect(isSplitTransaction({})).toBe(false);
  });

  it('is false when subtransactions is explicitly null', () => {
    expect(isSplitTransaction({ subtransactions: null })).toBe(false);
  });
});

describe('isUnassignableCategory', () => {
  it('is true for a category id absent from a non-empty assignable set', () => {
    expect(isUnassignableCategory(SPLIT_ID, new Set(['c1']))).toBe(true);
  });

  it('is false for a category id present in the assignable set', () => {
    expect(isUnassignableCategory('c1', new Set(['c1']))).toBe(false);
  });

  it('is false on an EMPTY assignable set — unknown universe, not "everything is unassignable"', () => {
    expect(isUnassignableCategory(SPLIT_ID, new Set())).toBe(false);
  });

  it('is false for a null or undefined category id (absent is not unassignable)', () => {
    expect(isUnassignableCategory(null, new Set(['c1']))).toBe(false);
    expect(isUnassignableCategory(undefined, new Set(['c1']))).toBe(false);
  });
});

describe('isLockedSplit', () => {
  it('is true when the transaction carries sub-lines', () => {
    expect(
      isLockedSplit({ subtransactions: [subTx(), subTx({ id: 's2' })] }, new Set(['c1']))
    ).toBe(true);
  });

  it('is false when subtransactions is an empty array (not actually a split)', () => {
    expect(isLockedSplit({ subtransactions: [] }, new Set(['c1']))).toBe(false);
  });

  it('is true (legacy fallback) for an unassignable category id with no subtransactions captured', () => {
    expect(isLockedSplit({ category_id: SPLIT_ID }, new Set(['c1']))).toBe(true);
  });

  it('is false on an empty assignable snapshot — the no-op doctrine wins over the legacy fallback', () => {
    expect(isLockedSplit({ category_id: SPLIT_ID }, new Set())).toBe(false);
  });

  it('is false for an assignable category id', () => {
    expect(isLockedSplit({ category_id: 'c1' }, new Set(['c1']))).toBe(false);
  });

  it('is false for a null category id', () => {
    expect(isLockedSplit({ category_id: null }, new Set(['c1']))).toBe(false);
  });
});

describe('splitRemainder', () => {
  it('is the total minus the sum of an empty line list', () => {
    expect(splitRemainder([], -100000)).toBe(-100000);
  });

  it('is zero when a single line covers the whole total', () => {
    expect(splitRemainder([mkLine('sl-1', -100000)], -100000)).toBe(0);
  });

  it('is zero for a balanced two-line split', () => {
    expect(splitRemainder([mkLine('sl-1', -60000), mkLine('sl-2', -40000)], -100000)).toBe(0);
  });

  it('is exactly the shortfall/excess in milliunits, no epsilon', () => {
    expect(splitRemainder([mkLine('sl-1', -60000), mkLine('sl-2', -40001)], -100000)).toBe(1);
    expect(splitRemainder([mkLine('sl-1', -60000), mkLine('sl-2', -39999)], -100000)).toBe(-1);
  });

  it('allows a line whose sign is opposite the total (a refund line inside an outflow split)', () => {
    expect(splitRemainder([mkLine('sl-1', -120000), mkLine('sl-2', 20000)], -100000)).toBe(0);
  });

  it('works for an inflow (positive total)', () => {
    expect(splitRemainder([mkLine('sl-1', 60000), mkLine('sl-2', 40000)], 100000)).toBe(0);
  });

  it('is zero for a split containing a zero-amount line that still balances', () => {
    expect(splitRemainder([mkLine('sl-1', 0), mkLine('sl-2', -100000)], -100000)).toBe(0);
  });
});

describe('validateSplitLines', () => {
  it('reports no_lines (and nothing else) for an empty split', () => {
    const result = validateSplitLines([], -100000);
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([{ kind: 'no_lines' }]);
  });

  it('reports too_few_lines for a single BALANCED line — a split needs >= 2 lines', () => {
    const result = validateSplitLines([mkLineCat('sl-1', -100000)], -100000);
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([{ kind: 'too_few_lines', count: 1 }]);
  });

  it('reports BOTH too_few_lines and unbalanced for a single unbalanced line, in that order', () => {
    const result = validateSplitLines([mkLineCat('sl-1', -90000)], -100000);
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([
      { kind: 'too_few_lines', count: 1 },
      { kind: 'unbalanced', remainder: -10000 },
    ]);
  });

  it('is ok for a balanced two-line split', () => {
    const result = validateSplitLines(
      [mkLineCat('sl-1', -60000), mkLineCat('sl-2', -40000)],
      -100000
    );
    expect(result.ok).toBe(true);
    expect(result.problems).toEqual([]);
  });

  it('reports unbalanced for a split off by a single milliunit', () => {
    const result = validateSplitLines(
      [mkLineCat('sl-1', -60000), mkLineCat('sl-2', -40001)],
      -100000
    );
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([{ kind: 'unbalanced', remainder: 1 }]);
  });

  it('reports zero_amount for a line with a zero amount', () => {
    const result = validateSplitLines([mkLineCat('sl-1', -100000), mkLineCat('sl-2', 0)], -100000);
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([{ kind: 'zero_amount', lineIds: ['sl-2'] }]);
  });

  it('reports missing_category for an uncategorized line', () => {
    const result = validateSplitLines(
      [mkLineCat('sl-1', -60000), mkLineCat('sl-2', -40000, null)],
      -100000
    );
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([{ kind: 'missing_category', lineIds: ['sl-2'] }]);
  });

  it('reports duplicate_line_id for two lines sharing an id', () => {
    const result = validateSplitLines(
      [mkLineCat('sl-1', -60000), mkLineCat('sl-1', -40000)],
      -100000
    );
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([{ kind: 'duplicate_line_id', lineIds: ['sl-1'] }]);
  });

  it('is ok for a balanced inflow split', () => {
    const result = validateSplitLines([mkLineCat('sl-1', 60000), mkLineCat('sl-2', 40000)], 100000);
    expect(result.ok).toBe(true);
  });

  it('is ok for a mixed-sign balanced split (a refund line inside an outflow split is legal)', () => {
    const result = validateSplitLines(
      [mkLineCat('sl-1', -120000), mkLineCat('sl-2', 20000)],
      -100000
    );
    expect(result.ok).toBe(true);
    expect(result.problems).toEqual([]);
  });

  it('is ok for a zero-total split', () => {
    const result = validateSplitLines([mkLineCat('sl-1', -1000), mkLineCat('sl-2', 1000)], 0);
    expect(result.ok).toBe(true);
  });

  it('reports multiple problems in the declared order: unbalanced, zero_amount, missing_category', () => {
    const result = validateSplitLines(
      [mkLineCat('sl-1', -60000), mkLineCat('sl-2', 0, null)],
      -100000
    );
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([
      { kind: 'unbalanced', remainder: -40000 },
      { kind: 'zero_amount', lineIds: ['sl-2'] },
      { kind: 'missing_category', lineIds: ['sl-2'] },
    ]);
  });

  it('reports two lines short by 3970 milliunits', () => {
    const result = validateSplitLines(
      [mkLineCat('sl-1', -173450), mkLineCat('sl-2', -17880)],
      -187360
    );
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([{ kind: 'unbalanced', remainder: 3970 }]);
  });

  it('rejects a line whose amount is not a number', () => {
    // Simulates the untrusted-JSON case: a hand-rolled request body sends amount as a string.
    const badLine = {
      lineId: 'sl-1',
      amount: '-100',
      categoryId: 'c1',
      categoryName: 'Cat',
      memo: null,
    } as unknown as SplitLine;
    const result = validateSplitLines([badLine, mkLineCat('sl-2', -900000)], -1000000);
    expect(result.ok).toBe(false);
    expect(result.problems).toContainEqual({ kind: 'malformed_amount', lineIds: ['sl-1'] });
  });

  it('rejects NaN and non-integer amounts', () => {
    const result = validateSplitLines([mkLineCat('sl-1', NaN), mkLineCat('sl-2', -100.5)], -100000);
    expect(result.ok).toBe(false);
    expect(result.problems).toContainEqual({
      kind: 'malformed_amount',
      lineIds: ['sl-1', 'sl-2'],
    });
  });

  it('reports malformed_amount before other problems', () => {
    // Also unbalanced (the string amount defeats the numeric sum), but malformed_amount is the
    // reason that should be surfaced first — the remainder is meaningless once one line's amount
    // isn't actually a number.
    const badLine = {
      lineId: 'sl-1',
      amount: '-30000',
      categoryId: 'c1',
      categoryName: 'Cat',
      memo: null,
    } as unknown as SplitLine;
    const result = validateSplitLines([badLine, mkLineCat('sl-2', -30000)], -100000);
    expect(result.ok).toBe(false);
    expect(result.problems[0]).toEqual({ kind: 'malformed_amount', lineIds: ['sl-1'] });
  });
});

describe('validateSplitLines — income-only category policy', () => {
  const outflowLines = [
    splitLine({
      lineId: 'sl-1',
      amount: -60000,
      categoryId: 'groceries',
      categoryName: '🍎 Groceries',
    }),
    splitLine({
      lineId: 'sl-2',
      amount: 10000,
      categoryId: RTA_ID,
      categoryName: 'Inflow: Ready to Assign',
    }),
    splitLine({
      lineId: 'sl-3',
      amount: -50000,
      categoryId: 'groceries',
      categoryName: '🍎 Groceries',
    }),
  ];

  it('reports disallowed_category for an income-only line inside an OUTFLOW split (parent sign)', () => {
    const v = validateSplitLines(outflowLines, -100000, { categories: CATEGORIES });
    expect(v.ok).toBe(false);
    expect(v.problems).toContainEqual({ kind: 'disallowed_category', lineIds: ['sl-2'] });
  });

  it('reports disallowed_category for a NEGATIVE income-only line even inside an inflow split (line sign)', () => {
    const lines = [
      splitLine({
        lineId: 'sl-1',
        amount: 6000000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
      }),
      splitLine({
        lineId: 'sl-2',
        amount: -1000000,
        categoryId: RTA_ID,
        categoryName: 'Inflow: Ready to Assign',
      }),
    ];
    expect(validateSplitLines(lines, 5000000, { categories: CATEGORIES }).problems).toContainEqual({
      kind: 'disallowed_category',
      lineIds: ['sl-2'],
    });
  });

  it('allows Ready to Assign on a positive line of an inflow split', () => {
    const lines = [
      splitLine({
        lineId: 'sl-1',
        amount: 4000000,
        categoryId: RTA_ID,
        categoryName: 'Inflow: Ready to Assign',
      }),
      splitLine({
        lineId: 'sl-2',
        amount: 1000000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
      }),
    ];
    expect(validateSplitLines(lines, 5000000, { categories: CATEGORIES }).ok).toBe(true);
  });

  it('without a policy snapshot (or with an empty one) validation is unchanged', () => {
    expect(validateSplitLines(outflowLines, -100000).ok).toBe(true);
    expect(validateSplitLines(outflowLines, -100000, { categories: [] }).ok).toBe(true);
  });

  it('reports disallowed_category LAST, after the other problem kinds', () => {
    // sl-2 (RTA) also makes this split unbalanced, so both problems fire — order must stay
    // stable so `problems` remains directly `toEqual`-comparable.
    const lines = [
      splitLine({
        lineId: 'sl-1',
        amount: -60000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
      }),
      splitLine({
        lineId: 'sl-2',
        amount: 10000,
        categoryId: RTA_ID,
        categoryName: 'Inflow: Ready to Assign',
      }),
    ];
    const v = validateSplitLines(lines, -100000, { categories: CATEGORIES });
    expect(v.problems).toEqual([
      { kind: 'unbalanced', remainder: -50000 },
      { kind: 'disallowed_category', lineIds: ['sl-2'] },
    ]);
  });
});

describe('isCompleteSplit — income-only category policy', () => {
  it('threads the policy through and rejects an income-only line', () => {
    const lines = [
      splitLine({
        lineId: 'sl-1',
        amount: -60000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
      }),
      splitLine({
        lineId: 'sl-2',
        amount: 10000,
        categoryId: RTA_ID,
        categoryName: 'Inflow: Ready to Assign',
      }),
      splitLine({
        lineId: 'sl-3',
        amount: -50000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
      }),
    ];
    expect(isCompleteSplit(lines, -100000, { categories: CATEGORIES })).toBe(false);
    expect(isCompleteSplit(lines, -100000)).toBe(true);
  });
});

describe('isCompleteSplit', () => {
  const cases: Array<{ lines: SplitLine[]; total: number }> = [
    { lines: [], total: -100000 },
    { lines: [mkLineCat('sl-1', -100000)], total: -100000 },
    { lines: [mkLineCat('sl-1', -90000)], total: -100000 },
    { lines: [mkLineCat('sl-1', -60000), mkLineCat('sl-2', -40000)], total: -100000 },
    { lines: [mkLineCat('sl-1', -60000), mkLineCat('sl-2', -40001)], total: -100000 },
    { lines: [mkLineCat('sl-1', -100000), mkLineCat('sl-2', 0)], total: -100000 },
    { lines: [mkLineCat('sl-1', -60000), mkLineCat('sl-2', -40000, null)], total: -100000 },
    { lines: [mkLineCat('sl-1', -60000), mkLineCat('sl-1', -40000)], total: -100000 },
    { lines: [mkLineCat('sl-1', 60000), mkLineCat('sl-2', 40000)], total: 100000 },
    { lines: [mkLineCat('sl-1', -120000), mkLineCat('sl-2', 20000)], total: -100000 },
    { lines: [mkLineCat('sl-1', -1000), mkLineCat('sl-2', 1000)], total: 0 },
    { lines: [mkLineCat('sl-1', -60000), mkLineCat('sl-2', 0, null)], total: -100000 },
    { lines: [mkLineCat('sl-1', -173450), mkLineCat('sl-2', -17880)], total: -187360 },
  ];

  it('agrees with validateSplitLines(...).ok on every case in the table', () => {
    for (const { lines, total } of cases) {
      expect(isCompleteSplit(lines, total)).toBe(validateSplitLines(lines, total).ok);
    }
  });
});

describe('applyRemainderTo', () => {
  it('puts the entire remainder onto the targeted line', () => {
    const lines = [mkLine('sl-1', -60000), mkLine('sl-2', -30000)];
    const out = applyRemainderTo(lines, 'sl-2', -100000);
    expect(out.find((l) => l.lineId === 'sl-2')?.amount).toBe(-40000);
    expect(out.find((l) => l.lineId === 'sl-1')?.amount).toBe(-60000);
  });

  it('returns the SAME reference for an unknown lineId', () => {
    const lines = [mkLine('sl-1', -60000), mkLine('sl-2', -30000)];
    expect(applyRemainderTo(lines, 'sl-99', -100000)).toBe(lines);
  });

  it('returns the SAME reference when already balanced', () => {
    const lines = [mkLine('sl-1', -60000), mkLine('sl-2', -40000)];
    expect(applyRemainderTo(lines, 'sl-2', -100000)).toBe(lines);
  });

  it('does not mutate the input array or its line objects', () => {
    const lines = [mkLine('sl-1', -60000), mkLine('sl-2', -30000)];
    const snapshot = lines.map((l) => ({ ...l }));
    applyRemainderTo(lines, 'sl-2', -100000);
    expect(lines).toEqual(snapshot);
  });
});

describe('nextLineId', () => {
  it('is sl-1 for an empty list', () => {
    expect(nextLineId([])).toBe('sl-1');
  });

  it('is max(existing N) + 1, NOT count + 1 (so removing a middle line cannot collide)', () => {
    expect(nextLineId([mkEmptyLine('sl-1'), mkEmptyLine('sl-3')])).toBe('sl-4');
  });

  it('ignores non-conforming ids safely', () => {
    expect(nextLineId([mkEmptyLine('foo'), mkEmptyLine('sl-2')])).toBe('sl-3');
    expect(nextLineId([mkEmptyLine('foo'), mkEmptyLine('bar')])).toBe('sl-1');
  });
});

describe('newSplitLine', () => {
  it('assigns the next line id and defaults to an uncategorized zero-amount line', () => {
    const created = newSplitLine([mkEmptyLine('sl-1')]);
    expect(created.lineId).toBe('sl-2');
    expect(created.amount).toBe(0);
    expect(created.categoryId).toBeNull();
    expect(created.categoryName).toBeNull();
    expect(created.memo).toBeNull();
  });

  it('accepts an explicit starting amount', () => {
    const created = newSplitLine([mkEmptyLine('sl-1')], -5000);
    expect(created.amount).toBe(-5000);
  });
});

describe('toSaveSubtransactions', () => {
  it('omits the memo key entirely for a blank (null) memo', () => {
    const [out] = toSaveSubtransactions([splitLine({ lineId: 'sl-1', amount: -1000, memo: null })]);
    expect(out).toBeDefined();
    expect('memo' in out!).toBe(false);
  });

  it('includes the memo key when non-blank', () => {
    const [out] = toSaveSubtransactions([splitLine({ lineId: 'sl-1', amount: -1000, memo: 'x' })]);
    expect(out?.memo).toBe('x');
  });

  it('emits an explicit null category_id (not omitted)', () => {
    const [out] = toSaveSubtransactions([
      splitLine({ lineId: 'sl-1', amount: -1000, categoryId: null }),
    ]);
    expect(out).toBeDefined();
    expect('category_id' in out!).toBe(true);
    expect(out?.category_id).toBeNull();
  });

  it('never emits a lineId key', () => {
    const [out] = toSaveSubtransactions([splitLine({ lineId: 'sl-1', amount: -1000 })]);
    expect(out).toBeDefined();
    expect('lineId' in out!).toBe(false);
  });

  it('never emits a payee_name key', () => {
    const [out] = toSaveSubtransactions([splitLine({ lineId: 'sl-1', amount: -1000 })]);
    expect(out).toBeDefined();
    expect('payee_name' in out!).toBe(false);
  });

  it('is a total function that never throws, even on invalid/unbalanced input', () => {
    expect(() =>
      toSaveSubtransactions([splitLine({ lineId: 'sl-1', amount: 0, categoryId: null })])
    ).not.toThrow();
  });
});

describe('shapeToLines', () => {
  it('converts shape lines to SplitLines with positional ids, amounts verbatim', () => {
    const lines = shapeToLines(shape());
    expect(lines).toEqual([
      { lineId: 'sl-1', amount: -173450, categoryId: 'c1', categoryName: 'Internet', memo: null },
      { lineId: 'sl-2', amount: -17880, categoryId: 'c2', categoryName: 'Phone', memo: 'monthly' },
    ]);
  });
});

describe('buildSplitSuggestion', () => {
  it('has zero remainder when the shape total matches the row total', () => {
    const suggestion = buildSplitSuggestion(shape(), -191330);
    expect(splitRemainder(suggestion.lines, -191330)).toBe(0);
  });

  it('carries the template amounts VERBATIM even when the row total differs', () => {
    const suggestion = buildSplitSuggestion(shape(), -187360);
    expect(suggestion.lines.map((l) => l.amount)).toEqual([-173450, -17880]);
    expect(suggestion.templateTotal).toBe(-191330);
    expect(splitRemainder(suggestion.lines, -187360)).toBe(3970);
  });

  it('sets source to payee_split_history', () => {
    expect(buildSplitSuggestion(shape(), -191330).source).toBe('payee_split_history');
  });

  it('maps history count to confidence: 1=low, 2=medium, >=3=high', () => {
    expect(buildSplitSuggestion(shape({ count: 1 }), -191330).confidence).toBe('low');
    expect(buildSplitSuggestion(shape({ count: 2 }), -191330).confidence).toBe('medium');
    expect(buildSplitSuggestion(shape({ count: 3 }), -191330).confidence).toBe('high');
    expect(buildSplitSuggestion(shape({ count: 18 }), -191330).confidence).toBe('high');
  });
});

describe('mode-exclusivity CLEAR_* constants', () => {
  it('CLEAR_SPLIT nulls out splitLines', () => {
    expect(CLEAR_SPLIT).toEqual({ splitLines: null });
  });

  it('CLEAR_TRANSFER nulls out all three transfer fields', () => {
    expect(CLEAR_TRANSFER).toEqual({
      transferPayeeId: null,
      transferAccountId: null,
      transferAccountName: null,
    });
  });

  it('CLEAR_CATEGORY nulls out categoryId/categoryName', () => {
    expect(CLEAR_CATEGORY).toEqual({ categoryId: null, categoryName: null });
  });
});

describe('PENDING_SPLIT_CONVERSION_SUPPORTED', () => {
  it('is true — plain-id split conversion was proven against the live API (probe ms0oo3wr, 2026-07-25)', () => {
    expect(PENDING_SPLIT_CONVERSION_SUPPORTED).toBe(true);
  });
});
