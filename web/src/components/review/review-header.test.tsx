// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ReviewHeader } from './review-header';
import { useSessionStore } from '@/stores/session-store';
import { candidateRow, session as sharedSession, policyCategories } from '@sync/test-support';
import type { SyncSession, SyncSessionCandidate } from '@sync/types';

afterEach(() => cleanup());

function newRow(over: Partial<SyncSessionCandidate> = {}): SyncSessionCandidate {
  return candidateRow({
    provider: { date: '2026-07-19', amount: -50, description: 'Shop', type: 'normal' },
    payeeName: 'Shop',
    ...over,
  });
}

function session(over: Partial<SyncSession> = {}): SyncSession {
  return sharedSession({
    id: 's1',
    createdAt: '2026-07-25T04:20:00.000Z',
    ynabAccountId: 'acct-7102',
    ynabAccountName: 'VISA - 7102 (S)',
    fetchDateRange: { start: '2026-06-25', end: '2026-07-25' },
    categories: policyCategories(),
    ...over,
  });
}

beforeEach(() => {
  useSessionStore.setState({ activeSession: null });
});

describe('ReviewHeader', () => {
  it.each([
    ['closed', 'Finished · Closed'],
    ['imported', 'Finished · Imported'],
  ] as const)(
    'says a %s review is finished, and offers no Import or Finish review',
    (status, label) => {
      useSessionStore.setState({
        activeSession: session({
          status,
          newTransactions: [newRow({ reviewStatus: 'approved', categoryId: 'groceries' })],
        }),
      });

      render(<ReviewHeader onImport={vi.fn()} onFinish={vi.fn()} readOnly />);

      expect(screen.getByText(label)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Finish review' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Import/ })).not.toBeInTheDocument();
    }
  );

  it('offers "Finish review" when nothing is approved', () => {
    useSessionStore.setState({ activeSession: session() });

    const onFinish = vi.fn();
    render(<ReviewHeader onImport={vi.fn()} onFinish={onFinish} />);

    const button = screen.getByRole('button', { name: 'Finish review' });
    fireEvent.click(button);
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: /Import/ })).not.toBeInTheDocument();
  });

  it('counts only genuinely ready approved rows toward the button label', () => {
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [
          newRow({ rowId: 'ready-1', reviewStatus: 'approved', categoryId: 'groceries' }),
          // Approved but no category/transfer/split — e.g. a legacy session, or a direct API
          // write that bypassed the demotion chokepoint.
          newRow({ rowId: 'not-ready-1', reviewStatus: 'approved', categoryId: null }),
        ],
      }),
    });

    render(<ReviewHeader onImport={vi.fn()} onFinish={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Import All Approved (1)' })).toBeInTheDocument();
    expect(screen.getByText(/Not ready/)).toHaveTextContent('1');
  });

  it('falls back to "Finish review" when every approved row is not-ready', () => {
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [
          newRow({ rowId: 'not-ready-1', reviewStatus: 'approved', categoryId: null }),
        ],
      }),
    });

    render(<ReviewHeader onImport={vi.fn()} onFinish={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Finish review' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Import All Approved/ })).not.toBeInTheDocument();
  });

  it('calls onImport when the ready button is clicked', () => {
    useSessionStore.setState({
      activeSession: session({
        newTransactions: [
          newRow({ rowId: 'ready-1', reviewStatus: 'approved', categoryId: 'groceries' }),
        ],
      }),
    });

    const onImport = vi.fn();
    render(<ReviewHeader onImport={onImport} onFinish={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Import All Approved (1)' }));
    expect(onImport).toHaveBeenCalledTimes(1);
  });
});
