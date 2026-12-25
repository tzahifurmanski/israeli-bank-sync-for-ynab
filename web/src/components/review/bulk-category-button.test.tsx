// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { candidateRow, session } from '@sync/test-support';

const toastMock = vi.hoisted(() =>
  Object.assign(vi.fn(), {
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  })
);
vi.mock('sonner', () => ({ toast: toastMock }));

import { BulkCategoryButton, bulkCategorySummary } from './bulk-category-button';
import { useSessionStore } from '@/stores/session-store';

beforeEach(() => {
  toastMock.mockReset();
  toastMock.success.mockReset();
  toastMock.warning.mockReset();
  toastMock.error.mockReset();
});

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

describe('BulkCategoryButton category-rule offers', () => {
  it('offers to remember each distinct eligible (payee, sign) once after bulk set', async () => {
    const categories = [
      {
        groupId: 'g1',
        groupName: 'Everyday',
        categories: [{ id: 'c1', name: 'Groceries', fullName: 'Everyday / Groceries' }],
      },
    ];
    const row1 = candidateRow({
      rowId: 'r1',
      payeeName: 'Shufersal',
      payeeAutoResolved: true,
      categoryId: null,
      categoryName: null,
    });
    const row2 = candidateRow({
      rowId: 'r2',
      payeeName: 'SHUFERSAL',
      payeeAutoResolved: true,
      categoryId: null,
      categoryName: null,
    });
    const row3 = candidateRow({
      rowId: 'r3',
      payeeName: 'Cafe',
      payeeAutoResolved: true,
      categoryId: 'c-old',
      categoryName: 'Old',
      categorySuggestion: {
        categoryId: 'c-old',
        categoryName: 'Old',
        source: 'payee_history',
        confidence: 'high',
        reason: 'history',
      },
    });
    const row4 = candidateRow({
      rowId: 'r4',
      payeeName: 'Rami Levy',
      payeeAutoResolved: true,
      categoryId: null,
      categoryName: null,
      provider: { ...row1.provider, amount: 50 },
    });

    useSessionStore.setState({
      activeSession: session({
        id: 's1',
        categories,
        newTransactions: [row1, row2, row3, row4],
        pendingUpdates: [],
      }),
      selectedRows: new Set(['r1', 'r2', 'r3', 'r4']),
    });
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

    render(
      <BulkCategoryButton
        categories={categories}
        amount={-50}
        onPick={(id, name) => useSessionStore.getState().bulkSetCategorySelected('s1', id, name)}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Set category' }));
    fireEvent.click(await screen.findByText('Everyday / Groceries'));

    await vi.waitFor(() => expect(toastMock.success).toHaveBeenCalledTimes(1));
    // row1 + row2 share normalized payee + outflow → 1 offer; row3 is payee_history → 0; row4 is inflow → 1 offer.
    expect(toastMock).toHaveBeenCalledTimes(2);
    expect(toastMock.mock.calls[0]?.[0]).toBe(
      'Always categorise Shufersal as Everyday / Groceries'
    );
    expect(toastMock.mock.calls[1]?.[0]).toBe(
      'Always categorise Rami Levy as Everyday / Groceries'
    );
  });
});
