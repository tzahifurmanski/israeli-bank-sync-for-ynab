// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { candidateRow, pendingRow, session } from '@sync/test-support';
import { resetSessionStore } from '@/stores/test-support/session-store';
import type { SyncSession, SyncSessionStatus } from '@sync/types';

const nav = vi.hoisted(() => ({ push: vi.fn(), params: { id: 's1' } }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push }),
  useParams: () => nav.params,
}));
// next/link needs the app-router context to render; stub it to a plain anchor.
vi.mock('next/link', () => import('@/test-support/next-link-stub'));

import SessionPage from './page';

/**
 * `/sessions` links every card here, finished ones included. The page rendered a
 * finished session with every editor, Approve, Ignore, Approve All and Finish review, and
 * imported rows with their editors in any session; the server refuses each of those (409,
 * DECISIONS #71), so a click was refused and the row reverted. Now the page offers none of
 * them, and keeps Un-ignore, which a finished session allows.
 */

const CATEGORIES = [
  {
    groupId: 'g1',
    groupName: 'Everyday',
    categories: [{ id: 'c1', name: 'Groceries', fullName: 'Everyday: Groceries' }],
  },
];

function makeSession(status: SyncSessionStatus): SyncSession {
  return session({
    id: 's1',
    status,
    ynabAccountName: 'Visa - 7103',
    categories: CATEGORIES,
    newTransactions: [
      candidateRow({
        rowId: 'new-1',
        payeeName: 'Corner Bakery',
        categoryId: 'c1',
        categoryName: 'Groceries',
        reviewStatus: 'imported',
      }),
      candidateRow({ rowId: 'new-2', payeeName: 'Book Nook', reviewStatus: 'pending' }),
    ],
    pendingUpdates: [
      pendingRow({
        rowId: 'upd-1',
        payeeName: 'Phone Co',
        categoryId: 'c1',
        reviewStatus: 'skipped',
      }),
    ],
    stats: { totalFetched: 4, matched: 0, pendingMatches: 1, new: 2, skipped: 0, ignored: 1 },
    ignoredRows: [
      {
        side: 'new',
        row: candidateRow({ rowId: 'new-9', payeeName: 'Gym Pass', reviewStatus: 'skipped' }),
      },
    ],
  });
}

let patches: string[] = [];
function stubServer(body: SyncSession): void {
  patches = [];
  global.fetch = vi.fn(async (input: unknown, init?: { method?: string }) => {
    if (init?.method === 'PATCH') patches.push(String(input));
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  });
}

beforeEach(() => resetSessionStore());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('/session/[id] — a finished review is read-only', () => {
  it.each(['closed', 'imported'] as const)(
    'a %s session offers no editor, approval, ignore, bulk action, import or finish',
    async (status) => {
      stubServer(makeSession(status));
      render(<SessionPage />);
      await screen.findByText('Corner Bakery');

      expect(
        screen.getByText(status === 'closed' ? 'Finished · Closed' : 'Finished · Imported')
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Finish review' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Import All Approved/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Approve All/ })).not.toBeInTheDocument();
      for (const label of ['Approve', 'Unapprove', 'Ignore', 'Un-ignore']) {
        expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
      }
      expect(screen.queryByPlaceholderText('Add memo...')).not.toBeInTheDocument();
      expect(screen.getByText('Book Nook').closest('button')).toBeNull();
      for (const box of screen.getAllByRole('checkbox')) expect(box).toBeDisabled();
      // Each row says what became of it.
      expect(screen.getByText('Imported')).toBeInTheDocument();
      expect(screen.getByText('Not triaged')).toBeInTheDocument();
      expect(screen.getByText('Ignored')).toBeInTheDocument();

      // The keyboard's approve (Space) and ignore (x) keys do nothing either, on any row.
      for (const key of ['j', ' ', 'x', 'j', ' ', 'x', 'j', ' ', 'x']) {
        fireEvent.keyDown(window, { key });
      }
      expect(patches).toEqual([]);

      // Un-ignore stays: a finished session allows it (DECISIONS #71), and says what it does.
      fireEvent.click(screen.getByRole('button', { name: /Ignored \(1\)/ }));
      expect(screen.getByRole('button', { name: 'Un-ignore Gym Pass' })).toHaveAttribute(
        'title',
        'Release the ignore: the next sync offers this row again'
      );
    }
  );

  it('an open session keeps its controls, and only its imported row is read-only', async () => {
    stubServer(makeSession('partially_imported'));
    render(<SessionPage />);
    await screen.findByText('Corner Bakery');

    expect(screen.queryByText(/^Finished/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Approve All/ })).toBeInTheDocument();
    expect(screen.getByText('Imported')).toBeInTheDocument();
    // The pending row and the skipped one keep their buttons; the imported one has none.
    expect(screen.getAllByLabelText('Approve')).toHaveLength(2);
    expect(screen.getAllByLabelText('Un-ignore')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /Ignored \(1\)/ }));
    expect(screen.getByRole('button', { name: 'Un-ignore Gym Pass' })).toHaveAttribute(
      'title',
      'Put this row back into review'
    );
  });

  it('loads the memo preference and lets the user toggle Details in memo', async () => {
    const patchCalls: Array<{ url: string; body: string }> = [];
    global.fetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/api/preferences' && init?.method === 'PATCH') {
        patchCalls.push({ url, body: typeof init.body === 'string' ? init.body : '' });
        return { ok: true, status: 200, json: async () => ({ detailsInMemo: false }) } as Response;
      }
      if (url === '/api/preferences') {
        return { ok: true, status: 200, json: async () => ({ detailsInMemo: true }) } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => makeSession('partially_imported'),
      } as Response;
    });

    render(<SessionPage />);
    await screen.findByText('Corner Bakery');

    const toggle = screen.getByRole('checkbox', { name: 'Details in memo' });
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(patchCalls).toEqual([
      { url: '/api/preferences', body: JSON.stringify({ detailsInMemo: false }) },
    ]);
  });

  it('ignores every editing shortcut on a read-only row and opens/closes the shortcuts dialog', async () => {
    stubServer(makeSession('partially_imported'));
    render(<SessionPage />);
    await screen.findByText('Corner Bakery');

    // First row is `imported` (read-only): Enter, e, m, t, s, Space, x do nothing.
    fireEvent.keyDown(window, { key: 'j' });
    for (const key of ['Enter', 'e', 'm', 't', 's', ' ', 'x']) {
      fireEvent.keyDown(window, { key });
    }
    expect(screen.queryByPlaceholderText('Search categories...')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Search payees...')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Search accounts...')).not.toBeInTheDocument();
    expect(patches).toEqual([]);

    // Toolbar `?` button opens the shortcuts dialog; Esc closes it and restores focus.
    const helpBtn = screen.getByRole('button', { name: 'Keyboard shortcuts' });
    helpBtn.focus();
    fireEvent.click(helpBtn);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Open category picker');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(helpBtn).toHaveFocus());
  });
});
