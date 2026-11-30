import { describe, expect, it } from '@jest/globals';
import { categoryList, pageOfRows, proposeAllowed, rowView, sessionView } from './review-view.js';
import {
  CATEGORIES,
  newRow,
  pendingUpdateRow,
  reviewSession,
  summary,
} from './test-support/fake-app.js';

describe('sessionView', () => {
  it('names the account and counts the rows still waiting', () => {
    expect(sessionView(summary())).toEqual({
      sessionId: '2026-06-01T09-00-00_max_7101A',
      account: 'Max - 7101 (A)',
      accountId: 'aa000001-0000-4000-8000-000000000001',
      provider: 'max',
      createdAt: '2026-06-01T09:00:00.000Z',
      status: 'pending_review',
      rowsWaiting: { new: 2, pendingUpdates: 1 },
    });
  });

  it('falls back to the sync-time stats for a summary without live counts', () => {
    const { waiting: _drop, ...old } = summary();
    expect(sessionView(old).rowsWaiting).toEqual({ new: 2, pendingUpdates: 1 });
  });
});

describe('proposeAllowed', () => {
  it('allows everything on a plain pending row', () => {
    expect(proposeAllowed(newRow())).toEqual({ payee: true, category: true, memo: true });
  });

  it.each(['approved', 'skipped', 'imported'])('allows nothing on a %s row', (reviewStatus) => {
    expect(proposeAllowed(newRow({ reviewStatus }))).toEqual({
      payee: false,
      category: false,
      memo: false,
    });
  });

  it("never a transfer's payee or category, only its memo", () => {
    expect(proposeAllowed(newRow({ transferPayeeId: 'tp-1' }))).toEqual({
      payee: false,
      category: false,
      memo: true,
    });
  });

  it('no single category on a split or on a locked existing split', () => {
    const split = newRow({ splitLines: [{}, {}] });
    expect(proposeAllowed(split)).toEqual({ payee: true, category: false, memo: true });
    expect(proposeAllowed(pendingUpdateRow({ categoryLocked: true })).category).toBe(false);
  });
});

describe('rowView', () => {
  it('shows a new row with the bank text, the suggestion and what may be proposed', () => {
    const view = rowView(
      newRow({
        provider: {
          date: '2026-05-11',
          amount: -89.9,
          description: 'EXMPL MKT 12',
          memo: 'x 7101',
        },
        categorySuggestion: {
          categoryId: 'cat-groceries',
          categoryName: 'Everyday / Groceries',
          source: 'payee_history',
          confidence: 'high',
          reason: 'Used 4 times',
        },
      }),
      'new'
    );
    expect(view).toEqual({
      rowId: 'new-1',
      kind: 'new',
      date: '2026-05-11',
      amount: -89.9,
      bankDescription: 'EXMPL MKT 12',
      bankMemo: 'x 7101',
      payee: 'EXMPL MKT 12',
      categoryId: null,
      categoryName: null,
      memo: null,
      suggestion: {
        categoryId: 'cat-groceries',
        categoryName: 'Everyday / Groceries',
        source: 'payee_history',
        confidence: 'high',
        reason: 'Used 4 times',
      },
      reviewStatus: 'pending',
      isTransfer: false,
      transferAccount: null,
      isSplit: false,
      categoryLocked: false,
      editable: true,
      canPropose: { payee: true, category: true, memo: true },
      agentProposed: { payee: null, memo: null },
    });
  });

  it("shows a pending update's existing YNAB transaction (amount in currency units) and its bank memo", () => {
    const view = rowView(pendingUpdateRow(), 'pendingUpdate');
    expect(view.bankMemo).toBe('card 7101');
    expect(view.existingYnab).toEqual({
      date: '2026-05-11',
      amount: -45,
      payee: 'Example Cafe',
      category: 'Going out',
      memo: 'from YNAB',
    });
  });

  it('shows a transfer, an earlier agent proposal, and a row that is no longer editable', () => {
    const view = rowView(
      newRow({
        reviewStatus: 'approved',
        transferPayeeId: 'tp-1',
        transferAccountName: 'Savings (Sam)',
        agentMemo: { value: 'to savings', reason: 'Monthly transfer' },
      }),
      'new'
    );
    expect(view).toMatchObject({
      isTransfer: true,
      transferAccount: 'Savings (Sam)',
      editable: false,
      agentProposed: { payee: null, memo: { value: 'to savings', reason: 'Monthly transfer' } },
    });
  });

  it('handles a pending update without its YNAB transaction or bank memo', () => {
    const { ynabTransaction: _y, bankMemo: _b, ...bare } = pendingUpdateRow();
    const view = rowView(bare, 'pendingUpdate');
    expect(view.existingYnab).toBeUndefined();
    expect(view.bankMemo).toBeNull();
  });
});

describe('pageOfRows', () => {
  const rows = Array.from({ length: 5 }, (_, i) =>
    newRow({ rowId: `new-${i + 1}`, reviewStatus: i === 1 ? 'approved' : 'pending' })
  );
  const session = reviewSession({ newTransactions: rows, pendingUpdates: [pendingUpdateRow()] });

  it('pages the pending rows in review order, new rows first', () => {
    const first = pageOfRows(session, { offset: 0, limit: 2, status: 'pending' });
    expect(first.totalRows).toBe(5);
    expect(first.rows.map((r) => r.rowId)).toEqual(['new-1', 'new-3']);
    expect(first.nextOffset).toBe(2);

    const last = pageOfRows(session, { offset: 4, limit: 2, status: 'pending' });
    expect(last.rows.map((r) => r.rowId)).toEqual(['upd-1']);
    expect(last.rows[0]?.kind).toBe('pendingUpdate');
    expect(last.nextOffset).toBeNull();
  });

  it('"all" includes the approved row', () => {
    const page = pageOfRows(session, { offset: 0, limit: 100, status: 'all' });
    expect(page.totalRows).toBe(6);
    expect(page.rows[1]).toMatchObject({ rowId: 'new-2', reviewStatus: 'approved' });
  });

  it('an offset past the end is an empty last page', () => {
    const page = pageOfRows(session, { offset: 50, limit: 10, status: 'all' });
    expect(page).toMatchObject({ rows: [], nextOffset: null, offset: 50 });
  });
});

describe('categoryList', () => {
  it('flattens the snapshot to ids with full names and their group', () => {
    expect(categoryList(CATEGORIES)).toEqual([
      { id: 'cat-groceries', name: 'Everyday / Groceries', group: 'Everyday' },
      { id: 'cat-dining', name: 'Everyday / Dining Out', group: 'Everyday' },
      {
        id: 'cat-rta',
        name: 'Internal Master Category / Inflow: Ready to Assign',
        group: 'Internal Master Category',
      },
    ]);
  });
});
