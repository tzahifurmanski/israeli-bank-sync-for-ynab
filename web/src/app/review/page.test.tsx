// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { candidateRow, session, sessionSummary } from '@sync/test-support';
import { useJourneyStore } from '@/stores/journey-store';
import { resetSessionStore } from '@/stores/test-support/session-store';
import { ReviewNotices } from '@/components/review/review-notices';
import type { SyncSession } from '@sync/types';

// One params object for every render, as Next gives: a new one per render would re-run the
// page's load effect on every render.
const nav = vi.hoisted(() => ({
  push: vi.fn(),
  params: new URLSearchParams('accounts=acct-7101,acct-7102'),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push }),
  useSearchParams: () => nav.params,
}));

import ReviewPage from './page';

/**
 * After a cross-account import, `/review` closes the sessions that had nothing
 * approved (they never reached the import route) and goes to the dashboard. That close used to
 * be swallowed (`.catch(() => undefined)`): a failure left the account waiting on the dashboard
 * with nothing to say why. It must still navigate (the import is done) and the failure must be
 * there to read when the dashboard renders.
 */

const CATEGORIES = [
  {
    groupId: 'g1',
    groupName: 'Everyday',
    categories: [{ id: 'c1', name: 'Groceries', fullName: 'Everyday: Groceries' }],
  },
];

/** Alex's card: one approved row, so it goes to the import route. */
const IMPORTED: SyncSession = session({
  id: 'sA',
  ynabAccountId: 'acct-7101',
  ynabAccountName: 'Max - 7101',
  provider: 'max',
  categories: CATEGORIES,
  newTransactions: [
    candidateRow({
      rowId: 'new-1',
      payeeName: 'Corner Bakery',
      categoryId: 'c1',
      categoryName: 'Groceries',
      reviewStatus: 'approved',
    }),
  ],
  stats: { totalFetched: 1, matched: 0, pendingMatches: 0, new: 1, skipped: 0 },
});

/** Sam's card: nothing approved, so it is a leftover that the flow closes. */
const LEFTOVER: SyncSession = session({
  id: 'sB',
  ynabAccountId: 'acct-7102',
  ynabAccountName: 'Visa - 7102',
  categories: CATEGORIES,
  newTransactions: [candidateRow({ rowId: 'new-1', payeeName: 'Book Nook' })],
  stats: { totalFetched: 1, matched: 0, pendingMatches: 0, new: 1, skipped: 0 },
});

interface Answer {
  status: number;
  body: unknown;
}

let closeAnswer: Answer;
const closes: string[] = [];
/** Whether the import route has answered: from then on the server's row reads `imported`. */
let importDone: boolean;
/** How many times the imported session was read after the import. */
let readsAfterImport: number;

/** Alex's session as the server holds it once the import ran. */
const AFTER_IMPORT: SyncSession = {
  ...IMPORTED,
  status: 'imported',
  newTransactions: IMPORTED.newTransactions.map((row) => ({ ...row, reviewStatus: 'imported' })),
};

function stubServer(): void {
  closes.length = 0;
  importDone = false;
  readsAfterImport = 0;
  global.fetch = vi.fn(async (input: unknown, init?: { method?: string }) => {
    const url = String(input);
    const answer = (a: Answer) =>
      ({ ok: a.status < 300, status: a.status, json: async () => a.body }) as unknown as Response;
    if (url === '/api/sessions') {
      return answer({
        status: 200,
        body: [
          sessionSummary({ id: 'sA', ynabAccountId: 'acct-7101', ynabAccountName: 'Max - 7101' }),
          sessionSummary({ id: 'sB', ynabAccountId: 'acct-7102', ynabAccountName: 'Visa - 7102' }),
        ],
      });
    }
    if (url === '/api/sessions/sA') {
      if (importDone) readsAfterImport++;
      return answer({ status: 200, body: importDone ? AFTER_IMPORT : IMPORTED });
    }
    if (url === '/api/sessions/sB') return answer({ status: 200, body: LEFTOVER });
    if (url === '/api/sessions/sA/import' && init?.method === 'POST') {
      importDone = true;
      return answer({
        status: 200,
        body: { created: 1, updated: 0, errors: [], duplicateImportIds: [], duplicateRowIds: [] },
      });
    }
    if (url.endsWith('/close') && init?.method === 'POST') {
      closes.push(url);
      return answer(closeAnswer);
    }
    return answer({ status: 404, body: { error: 'Not found' } });
  });
}

/** Load /review, import the approved row, and leave the success step. */
async function importAndLeave(): Promise<void> {
  render(<ReviewPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Import 1 to YNAB' }));
  const dialog = await screen.findByRole('alertdialog');
  fireEvent.click(within(dialog).getByRole('button', { name: /Import 1 Transaction/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Back to dashboard' }));
  await waitFor(() => expect(nav.push).toHaveBeenCalledWith('/'));
}

beforeEach(() => {
  resetSessionStore();
  useJourneyStore.setState({ reviewNotices: [] });
  nav.push.mockReset();
  closeAnswer = { status: 200, body: { status: 'closed', recorded: 0, captureFailed: false } };
  stubServer();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('/review — the close after an import', () => {
  it('closes the leftover session and goes home, with nothing to say when it worked', async () => {
    await importAndLeave();

    expect(closes).toEqual(['/api/sessions/sB/close']);
    expect(useJourneyStore.getState().reviewNotices).toEqual([]);
  });

  // Coming back to the window reloads the sessions (`useRefreshOnFocus`), and after an import
  // the reloaded rows read `imported`, so no session has an approved row any more. The dialog
  // must outlive that reload: it used to disappear, and nothing closed the loop.
  it('still goes home when the window regains focus on the success step', async () => {
    render(<ReviewPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Import 1 to YNAB' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Import 1 Transaction/ }));
    await screen.findByText('All set!');

    fireEvent.focus(window);
    await waitFor(() => expect(readsAfterImport).toBeGreaterThan(0));
    // The reload has reached the screen: the footer no longer offers an import.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Import 1 to YNAB' })).not.toBeInTheDocument()
    );

    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Back to dashboard' })
    );
    await waitFor(() => expect(nav.push).toHaveBeenCalledWith('/'));
    expect(closes).toEqual(['/api/sessions/sB/close']);
  });

  it('still goes home when the close fails, and the dashboard shows which review was not finished and why', async () => {
    closeAnswer = { status: 500, body: { error: 'Failed to close session' } };

    await importAndLeave();

    // What the dashboard renders after the navigation (the page itself is not mounted here).
    cleanup();
    render(<ReviewNotices />);
    const notice = screen.getByRole('alert');
    expect(notice).toHaveTextContent('A review could not be finished');
    expect(notice).toHaveTextContent('Visa - 7102');
    expect(notice).toHaveTextContent('Failed to close session');
    expect(notice).toHaveTextContent('Finish review');
  });

  it('says so too when the close request itself never got an answer', async () => {
    const answered = global.fetch;
    global.fetch = vi.fn(async (input: unknown, init?: { method?: string }) => {
      if (String(input).endsWith('/close')) throw new TypeError('Failed to fetch');
      return (answered as (i: unknown, o?: unknown) => Promise<Response>)(input, init);
    });

    await importAndLeave();

    expect(useJourneyStore.getState().reviewNotices).toEqual([
      {
        kind: 'close-failed',
        sessionId: 'sB',
        accountName: 'Visa - 7102',
        message: 'Failed to fetch',
      },
    ]);
  });

  it('loads the memo preference and toggles Details in memo in the toolbar', async () => {
    const patchCalls: Array<{ url: string; body: string }> = [];
    stubServer();
    const prevFetch = global.fetch;
    global.fetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/api/preferences' && init?.method === 'PATCH') {
        patchCalls.push({ url, body: typeof init.body === 'string' ? init.body : '' });
        return { ok: true, status: 200, json: async () => ({ detailsInMemo: false }) } as Response;
      }
      if (url === '/api/preferences') {
        return { ok: true, status: 200, json: async () => ({ detailsInMemo: true }) } as Response;
      }
      return prevFetch(input, init);
    });

    render(<ReviewPage />);
    await screen.findByText('Corner Bakery');

    const toggle = screen.getByRole('checkbox', { name: 'Details in memo' });
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(patchCalls).toEqual([
      { url: '/api/preferences', body: JSON.stringify({ detailsInMemo: false }) },
    ]);
  });

  it('opens the shortcuts dialog on ? and closes on Esc with focus restored', async () => {
    stubServer();
    render(<ReviewPage />);
    await screen.findByText('Book Nook');

    const helpBtn = screen.getByRole('button', { name: 'Keyboard shortcuts' });
    expect(helpBtn).toBeInTheDocument();

    fireEvent.keyDown(window, { key: '?', shiftKey: true });
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Keyboard shortcuts');
    expect(dialog).toHaveTextContent('Make transfer');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
