// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ImportFooter } from './import-footer';
import { useSessionStore } from '@/stores/session-store';
import { pendingRow as sharedPendingRow, session as sharedSession } from '@sync/test-support';
import type { SyncSession, SyncSessionPendingUpdate } from '@sync/types';

afterEach(() => cleanup());

// This file's own default `reviewStatus: 'skipped'` (not the shared 'pending') is relied on by
// the "everything skipped" test below, so it's pinned here rather than left to the shared
// builder's default.
function pendingRow(over: Partial<SyncSessionPendingUpdate> = {}): SyncSessionPendingUpdate {
  return sharedPendingRow({
    provider: {
      date: '2026-07-19',
      amount: -187.36,
      description: 'פרטנר',
      identifier: '30000000950',
      type: 'normal',
    },
    ynabTransaction: {
      id: 'ynab-1',
      date: '2026-07-18',
      amount: -191330,
      payee_name: 'פרטנר',
      memo: null,
      import_id: null,
      cleared: 'uncleared',
    },
    payeeName: 'פרטנר',
    reviewStatus: 'skipped',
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
    stats: { totalFetched: 8, matched: 6, pendingMatches: 2, new: 0, skipped: 0 },
    ...over,
  });
}

beforeEach(() => {
  useSessionStore.setState({ activeSessions: [] });
});

describe('ImportFooter', () => {
  it('offers "Finish review" when nothing is approved — a rejected-everything review must end', () => {
    // The stuck-review case: both rows skipped, so there is nothing to import and the old
    // disabled Import button left no way out of the session.
    useSessionStore.setState({
      activeSessions: [session({ pendingUpdates: [pendingRow(), pendingRow({ rowId: 'upd-2' })] })],
    });

    const onFinish = vi.fn();
    render(<ImportFooter onImport={vi.fn()} onFinish={onFinish} />);

    const button = screen.getByRole('button', { name: 'Finish review' });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: /Import/ })).not.toBeInTheDocument();
  });

  it('offers Import (not Finish) as soon as one row is approved', () => {
    useSessionStore.setState({
      activeSessions: [
        session({
          pendingUpdates: [pendingRow({ reviewStatus: 'approved', categoryId: 'cat-1' })],
        }),
      ],
    });

    const onImport = vi.fn();
    render(<ImportFooter onImport={onImport} onFinish={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Import 1 to YNAB' }));
    expect(onImport).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Finish review' })).not.toBeInTheDocument();
  });

  it('counts approved rows across every account in scope', () => {
    // categoryId set on both: a bare `categoryId: null` row is not genuinely approvable —
    // this test is about cross-account aggregation, not readiness, so the fixtures need a real
    // category to isolate that.
    useSessionStore.setState({
      activeSessions: [
        session({
          pendingUpdates: [pendingRow({ reviewStatus: 'approved', categoryId: 'cat-1' })],
        }),
        session({
          id: 's2',
          ynabAccountId: 'acct-max',
          pendingUpdates: [
            pendingRow({ rowId: 'upd-2', reviewStatus: 'approved', categoryId: 'cat-1' }),
          ],
        }),
      ],
    });

    render(<ImportFooter onImport={vi.fn()} onFinish={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Import 2 to YNAB' })).toBeInTheDocument();
  });

  it('excludes an approved-but-not-ready row from the Import count and surfaces a "Not ready" stat', () => {
    useSessionStore.setState({
      activeSessions: [
        session({
          pendingUpdates: [
            pendingRow({ rowId: 'ready-1', reviewStatus: 'approved', categoryId: 'cat-1' }),
            // Approved but no category/transfer/split — e.g. a legacy session file, or a direct
            // API write that bypassed the demotion chokepoint.
            pendingRow({ rowId: 'not-ready-1', reviewStatus: 'approved', categoryId: null }),
          ],
        }),
      ],
    });

    render(<ImportFooter onImport={vi.fn()} onFinish={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Import 1 to YNAB' })).toBeInTheDocument();
    expect(screen.getByText('Not ready')).toBeInTheDocument();
    // The "Not ready" stat's own value — scope the lookup to its container so this doesn't
    // accidentally match some other "1" on the page.
    expect(screen.getByText('Not ready').nextElementSibling).toHaveTextContent('1');
  });
});
