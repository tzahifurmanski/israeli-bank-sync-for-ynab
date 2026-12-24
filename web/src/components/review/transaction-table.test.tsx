// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { useSessionStore } from '@/stores/session-store';
import { resetSessionStore } from '@/stores/test-support/session-store';
import { candidateRow, session } from '@sync/test-support';
import { TransactionTable } from './transaction-table';

beforeEach(() => resetSessionStore());
afterEach(() => cleanup());

it('selects only visible amount matches after collapsing the first payee', () => {
  const provider = { ...candidateRow().provider, amount: 250 };
  useSessionStore.setState({
    activeSession: session({
      newTransactions: [
        candidateRow({ rowId: 'a', payeeName: 'Bakery', provider }),
        candidateRow({ rowId: 'b', payeeName: 'Cafe', provider: { ...provider, amount: -250 } }),
        candidateRow({ rowId: 'c', payeeName: 'Cafe', provider: { ...provider, amount: -25 } }),
      ],
      pendingUpdates: [],
    }),
    sort: { field: 'date', direction: 'asc', groupByPayee: true },
    search: '250',
  });
  render(<TransactionTable focusedRowId={null} />);
  expect(screen.getByRole('button', { name: 'Cafe (1)' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Bakery (1)' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select all visible transactions' }));
  expect([...useSessionStore.getState().selectedRows]).toEqual(['b']);
});

describe('TransactionTable — notification strip', () => {
  // A failure notice can land while rows are selected: `approveHighConfidenceReview` never
  // touches the selection, and a single-row edit can fail with other rows checked. The strip used
  // to render only when nothing was selected — designed for the "Approved N" summary, which is
  // set right after the selection is cleared — so such a failure expired unseen.
  it('shows the notification even while rows are selected', () => {
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [candidateRow({ rowId: 'new-1' }), candidateRow({ rowId: 'new-2' })],
      }),
      selectedRows: new Set(['new-1']),
      notification: "Couldn't save changes (Bulk update failed: 500) — those rows were reverted.",
    });

    render(<TransactionTable focusedRowId={null} />);

    expect(screen.getByText(/Couldn't save changes/)).toBeInTheDocument();
    expect(screen.getByText('1 selected')).toBeInTheDocument(); // the toolbar is still there too
  });
});

describe('TransactionTable — bulk Set category', () => {
  it('runs the single-session bulk set for this session with the picked category', async () => {
    const bulkSet = vi.fn().mockResolvedValue({
      categoryName: 'Everyday / Groceries',
      applied: [],
      skipped: 0,
      undo: () => {},
    });
    useSessionStore.setState({
      activeSession: session({
        id: 's1',
        categories: [
          {
            groupId: 'g1',
            groupName: 'Everyday',
            categories: [{ id: 'c1', name: 'Groceries', fullName: 'Everyday / Groceries' }],
          },
        ],
        newTransactions: [candidateRow({ rowId: 'new-1' })],
      }),
      selectedRows: new Set(['new-1']),
      bulkSetCategorySelected: bulkSet,
    });

    render(<TransactionTable focusedRowId={null} />);
    fireEvent.click(screen.getByRole('button', { name: /Set category/ }));
    fireEvent.click(await screen.findByRole('option', { name: /Groceries/ }));

    expect(bulkSet).toHaveBeenCalledWith('s1', 'c1', 'Everyday / Groceries');
  });
});
