// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { bulkCategorySummary } from './bulk-category-button';

const outcome = (applied: number, skipped: number) => ({
  categoryName: 'Everyday / Groceries',
  applied: Array.from({ length: applied }, (_, i) => ({ sessionId: 's1', rowId: `new-${i}` })),
  skipped,
  undo: () => {},
});

describe('bulkCategorySummary', () => {
  it('counts what was set, singular and plural', () => {
    expect(bulkCategorySummary(outcome(1, 0))).toEqual({
      title: 'Set Everyday / Groceries on 1 transaction',
      description: undefined,
    });
    expect(bulkCategorySummary(outcome(3, 0)).title).toBe(
      'Set Everyday / Groceries on 3 transactions'
    );
  });

  it('says how many were skipped and why', () => {
    expect(bulkCategorySummary(outcome(2, 1)).description).toMatch(
      /^1 skipped: a transfer, a split/
    );
  });

  it('says so when no selected row could take the category', () => {
    expect(bulkCategorySummary(outcome(0, 2)).title).toBe(
      'No selected transaction can take Everyday / Groceries'
    );
  });
});
