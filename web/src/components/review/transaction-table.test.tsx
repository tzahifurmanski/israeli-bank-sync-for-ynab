// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { useSessionStore } from '@/stores/session-store';
import { resetSessionStore } from '@/stores/test-support/session-store';
import { candidateRow, session } from '@sync/test-support';
import { TransactionTable } from './transaction-table';

beforeEach(() => resetSessionStore());
afterEach(() => cleanup());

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
