// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { FinishReviewDialog } from './finish-review-dialog';
import { useSessionStore } from '@/stores/session-store';
import { useJourneyStore } from '@/stores/journey-store';

afterEach(() => cleanup());

const closeSessions = vi.fn();

beforeEach(() => {
  closeSessions.mockReset().mockResolvedValue({ storeNotices: [], failed: [] });
  useSessionStore.setState({ closeSessions });
  useJourneyStore.setState({ reviewNotices: [] });
});

function renderDialog(rows: Array<{ reviewStatus: string }>, onFinished = vi.fn()) {
  render(
    <FinishReviewDialog
      sessionIds={['s1']}
      rows={rows}
      open
      onOpenChange={vi.fn()}
      onFinished={onFinished}
    />
  );
  return onFinished;
}

describe('FinishReviewDialog', () => {
  it('promises the UNTRIAGED rows will come back — leaving a row is "not now"', () => {
    renderDialog([{ reviewStatus: 'pending' }, { reviewStatus: 'pending' }]);

    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      /the 2 transactions you didn't triage will be offered again on the next sync/i
    );
  });

  it('says the IGNORED rows will not come back — Skip means never', () => {
    renderDialog([{ reviewStatus: 'skipped' }, { reviewStatus: 'skipped' }]);

    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent(/the 2 transactions you ignored won't be offered again/i);
    expect(dialog).not.toHaveTextContent(/offered again on the next sync/i);
  });

  it('counts ignored and untriaged rows separately — their outcomes differ', () => {
    renderDialog([
      { reviewStatus: 'skipped' },
      { reviewStatus: 'pending' },
      { reviewStatus: 'pending' },
    ]);

    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent(/the 1 transaction you ignored/i);
    expect(dialog).toHaveTextContent(/the 2 transactions you didn't triage/i);
  });

  it('says nothing about returning rows when every row was already imported', () => {
    renderDialog([{ reviewStatus: 'imported' }]);

    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent(/marked done/i);
    expect(dialog).not.toHaveTextContent(/offered again/i);
  });

  it('uses the singular for one row', () => {
    renderDialog([{ reviewStatus: 'pending' }]);

    expect(screen.getByRole('alertdialog')).toHaveTextContent(/the 1 transaction you didn't/i);
  });

  it('closes the sessions and reports back on confirm', async () => {
    const onFinished = renderDialog([{ reviewStatus: 'skipped' }]);

    fireEvent.click(screen.getByRole('button', { name: 'Finish review' }));

    await waitFor(() => expect(closeSessions).toHaveBeenCalledWith(['s1']));
    await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));
  });

  it('keeps what the close said about the ledger in the review notices (DECISIONS #134)', async () => {
    closeSessions.mockReset().mockResolvedValue({
      storeNotices: [{ store: 'ledger', kind: 'capture-failed' }],
      failed: [],
    });
    const onFinished = renderDialog([{ reviewStatus: 'skipped' }]);

    fireEvent.click(screen.getByRole('button', { name: 'Finish review' }));

    await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));
    expect(useJourneyStore.getState().reviewNotices).toEqual([
      { kind: 'store', notice: { store: 'ledger', kind: 'capture-failed' } },
    ]);
  });

  it('keeps the dialog open on a close that failed, naming the account when there are several', async () => {
    closeSessions.mockReset().mockResolvedValue({
      storeNotices: [],
      failed: [{ sessionId: 's2', accountName: 'Visa - 7102', message: 'Failed to close session' }],
    });
    const onFinished = vi.fn();
    render(
      <FinishReviewDialog
        sessionIds={['s1', 's2']}
        rows={[{ reviewStatus: 'skipped' }]}
        open
        onOpenChange={vi.fn()}
        onFinished={onFinished}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Finish review' }));

    expect(await screen.findByText('Visa - 7102: Failed to close session')).toBeInTheDocument();
    expect(onFinished).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Finish review' })).not.toBeDisabled();
  });

  it('surfaces a failure and does NOT report the review finished', async () => {
    closeSessions.mockReset().mockRejectedValue(new Error('disk full'));
    const onFinished = renderDialog([{ reviewStatus: 'skipped' }]);

    fireEvent.click(screen.getByRole('button', { name: 'Finish review' }));

    await waitFor(() => expect(screen.getByText('disk full')).toBeInTheDocument());
    expect(onFinished).not.toHaveBeenCalled();
  });
});
