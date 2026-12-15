// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useSessionStore } from '@/stores/session-store';
import { resetSessionStore } from '@/stores/test-support/session-store';
import { candidateRow, pendingRow, session } from '@sync/test-support';
import { mergeTransactions } from '@sync/review-merge';
import { AggregatedTransactionTable } from './aggregated-transaction-table';

beforeEach(() => resetSessionStore());
afterEach(() => cleanup());

describe('AggregatedTransactionTable', () => {
  // /review computes the merged view ONCE and hands the rows down; the table must not
  // re-derive them from the store (it used to — two computations per change, and two places
  // that had to agree on the row order the keyboard nav uses).
  it('renders exactly the rows it is given, even under a store filter that would hide them', () => {
    const s1 = session({
      id: 's1',
      newTransactions: [candidateRow({ rowId: 'new-1', payeeName: 'Given Row' })],
    });
    useSessionStore.setState({
      activeSessions: [s1],
      filter: { tab: 'approved', type: 'all' }, // would hide this pending row if re-derived
    });
    // Tagged the way production tags them (the merge step, minus filter/sort/search).
    const rows = mergeTransactions([s1]).newTransactions;

    render(
      <TooltipProvider>
        <AggregatedTransactionTable newTransactions={rows} pendingUpdates={[]} focusedGid={null} />
      </TooltipProvider>
    );

    expect(screen.getByText('Given Row')).toBeInTheDocument();
    expect(screen.queryByText('No transactions match the current filter')).toBeNull();
  });

  // A failure notice can land while rows are selected: `approveHighConfidenceReview` never
  // touches the selection, and a single-row edit can fail with other rows checked. The strip used
  // to render only when nothing was selected — designed for the "Approved N" summary, which is
  // set right after the selection is cleared — so such a failure expired unseen.
  it('shows the notification even while rows are selected', () => {
    const s1 = session({
      id: 's1',
      newTransactions: [candidateRow({ rowId: 'new-1' }), candidateRow({ rowId: 'new-2' })],
    });
    useSessionStore.setState({
      activeSessions: [s1],
      selectedRows: new Set(['s1::new-1']),
      notification: "Couldn't save changes (Bulk update failed: 500) — those rows were reverted.",
    });

    render(
      <TooltipProvider>
        <AggregatedTransactionTable
          newTransactions={mergeTransactions([s1]).newTransactions}
          pendingUpdates={[]}
          focusedGid={null}
        />
      </TooltipProvider>
    );

    expect(screen.getByText(/Couldn't save changes/)).toBeInTheDocument();
    expect(screen.getByText('1 selected')).toBeInTheDocument(); // the toolbar is still there too
  });

  // Two cards of one provider share a monogram ("IC"), so each row's tile is labelled with its
  // own session's account name, the one its hover tooltip shows.
  it("labels each row's monogram with its own account's name", () => {
    const s1 = session({
      id: 's1',
      provider: 'isracard',
      ynabAccountId: 'acc-1',
      ynabAccountName: 'Isracard - 7105 (A)',
      newTransactions: [candidateRow({ rowId: 'new-1' })],
    });
    const s2 = session({
      id: 's2',
      provider: 'isracard',
      ynabAccountId: 'acc-2',
      ynabAccountName: 'Isracard - 7106 (S)',
      pendingUpdates: [pendingRow({ rowId: 'pend-1' })],
    });
    useSessionStore.setState({ activeSessions: [s1, s2] });
    const merged = mergeTransactions([s1, s2]);

    render(
      <TooltipProvider>
        <AggregatedTransactionTable
          newTransactions={merged.newTransactions}
          pendingUpdates={merged.pendingUpdates}
          focusedGid={null}
        />
      </TooltipProvider>
    );

    expect(screen.getByRole('img', { name: 'Isracard - 7105 (A)' })).toHaveTextContent('IC');
    expect(screen.getByRole('img', { name: 'Isracard - 7106 (S)' })).toHaveTextContent('IC');
  });
});
