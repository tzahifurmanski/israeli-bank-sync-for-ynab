// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import type { SyncSession, SyncSessionCandidate } from '@sync/types';
import { DUPLICATE_IMPORT_ID_NOTE } from '@sync/review-table-view';

const mocks = vi.hoisted(() => ({
  store: {
    activeSession: null as SyncSession | null,
    activeSessions: [] as unknown[],
    fetchSession: vi.fn(),
    fetchSessionsForReview: vi.fn(async (_accountIds: string[]) => undefined),
    reviewScope: [] as string[],
  },
}));
vi.mock('@/stores/session-store', () => ({
  useSessionStore: (sel: (s: typeof mocks.store) => unknown) => sel(mocks.store),
}));

import { ImportDialog, DO_NOT_REIMPORT_TEXT } from './import-dialog';
import { ReviewNotices } from '@/components/review/review-notices';
import { useJourneyStore } from '@/stores/journey-store';
import { DemoModeProvider } from '@/lib/demo-context';
import { itemAt } from '@sync/test-support';

function approved(rowId: string): SyncSessionCandidate {
  return {
    rowId,
    provider: { date: '2026-02-01', amount: -100, description: 'Shop', type: 'normal' },
    payeeName: 'Shop',
    payeeAutoResolved: false,
    categorySuggestion: null,
    categoryId: 'c1',
    categoryName: 'Groceries',
    memo: null,
    reviewStatus: 'approved',
  };
}

// Approved but no category/transfer/split — not genuinely importable.
function notReadyRow(rowId: string): SyncSessionCandidate {
  return { ...approved(rowId), categoryId: null, categoryName: null };
}

function sess(id: string, accountName: string, rows: SyncSessionCandidate[]): SyncSession {
  return {
    id,
    createdAt: '2026-02-01T10:00:00.000Z',
    provider: 'visaCal',
    ynabAccountId: `acct-${id}`,
    ynabAccountName: accountName,
    fetchDateRange: { start: '2026-01-01', end: '2026-02-01' },
    stats: { totalFetched: 0, matched: 0, pendingMatches: 0, new: 0, skipped: 0 },
    newTransactions: rows,
    pendingUpdates: [],
    skippedTransactions: [],
    categories: [],
    payeeCategoryMap: [],
    existingPayees: [],
    status: 'pending_review',
  };
}

let fetchCalls: string[] = [];
function stubImport(byId: Record<string, { status: number; body?: unknown }>) {
  fetchCalls = [];
  global.fetch = vi.fn(async (input: unknown) => {
    const url = String(input);
    fetchCalls.push(url);
    const id = url.match(/\/api\/sessions\/([^/]+)\/import/)?.[1];
    const r = id ? byId[id] : undefined;
    if (!r)
      return {
        ok: false,
        status: 404,
        json: async () => ({ error: 'not found' }),
      } as unknown as Response;
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body ?? {},
    } as unknown as Response;
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  mocks.store.activeSession = null;
  mocks.store.activeSessions = [];
  mocks.store.fetchSession.mockClear();
  mocks.store.fetchSessionsForReview.mockReset();
  mocks.store.reviewScope = [];
});

describe('ImportDialog — set-mode (cross-account)', () => {
  it('loops the per-session endpoint SEQUENTIALLY and aggregates created/updated', async () => {
    mocks.store.activeSessions = [
      sess('sA', 'Visa A', [approved('new-1')]),
      sess('sB', 'Max B', [approved('new-1')]),
    ];
    stubImport({
      sA: { status: 200, body: { created: 1, updated: 0, errors: [], duplicateImportIds: [] } },
      sB: { status: 200, body: { created: 1, updated: 2, errors: [], duplicateImportIds: [] } },
    });

    render(<ImportDialog sessionIds={['sA', 'sB']} open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Import 2 Transactions/ }));

    await screen.findByText('All set!');
    expect(fetchCalls).toEqual(['/api/sessions/sA/import', '/api/sessions/sB/import']); // sequential, in order
    expect(screen.getByText('All set!').closest('div')).toHaveTextContent('2 created');
    expect(screen.getByText('All set!').closest('div')).toHaveTextContent('across 2 accounts');
  });

  it('treats a 409 as a benign skip (already imported), not a failure', async () => {
    mocks.store.activeSessions = [
      sess('sA', 'Visa A', [approved('new-1')]),
      sess('sB', 'Max B', [approved('new-1')]),
    ];
    stubImport({
      sA: { status: 200, body: { created: 1, updated: 0, errors: [], duplicateImportIds: [] } },
      sB: {
        status: 409,
        body: { error: 'Session has already been imported', reason: 'alreadyImported' },
      },
    });

    render(<ImportDialog sessionIds={['sA', 'sB']} open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Import 2 Transactions/ }));

    await screen.findByText('All set!');
    expect(screen.getByText('All set!').closest('div')).toHaveTextContent('1 already imported');
  });

  it('treats a 409 budget-mismatch refusal in set-mode as an error, not already imported', async () => {
    const onImported = vi.fn();
    mocks.store.activeSessions = [sess('sA', 'Visa A', [approved('new-1')])];
    stubImport({
      sA: {
        status: 409,
        body: {
          error:
            'Session was synced against a different YNAB budget (budget-a) than the current budget (budget-b). Re-sync the account or switch YNAB_BUDGET_ID back to import it.',
          reason: 'budgetMismatch',
        },
      },
    });

    render(
      <ImportDialog sessionIds={['sA']} open onOpenChange={vi.fn()} onImported={onImported} />
    );
    fireEvent.click(screen.getByRole('button', { name: /Import 1 Transaction/ }));

    await screen.findByText('Import Failed');
    expect(screen.queryByText('All set!')).not.toBeInTheDocument();
    expect(screen.getByText(/different YNAB budget \(budget-a\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Back to Review/ }));
    expect(onImported).not.toHaveBeenCalled();
  });

  it('treats a 409 superseded refusal in set-mode as an error, not already imported', async () => {
    mocks.store.activeSessions = [sess('sA', 'Visa A', [approved('new-1')])];
    stubImport({
      sA: {
        status: 409,
        body: {
          error: 'Session was superseded by a newer sync',
          reason: 'superseded',
        },
      },
    });

    render(<ImportDialog sessionIds={['sA']} open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Import 1 Transaction/ }));

    await screen.findByText('Import Failed');
    expect(screen.queryByText('All set!')).not.toBeInTheDocument();
    expect(screen.getByText(/superseded by a newer sync/)).toBeInTheDocument();
  });

  it('surfaces a per-account partial failure while still importing the others', async () => {
    mocks.store.activeSessions = [
      sess('sA', 'Visa A', [approved('new-1')]),
      sess('sB', 'Max B', [approved('new-1')]),
    ];
    stubImport({
      sA: { status: 200, body: { created: 1, updated: 0, errors: [], duplicateImportIds: [] } },
      sB: { status: 500, body: { error: 'YNAB 500' } },
    });

    render(<ImportDialog sessionIds={['sA', 'sB']} open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Import 2 Transactions/ }));

    await screen.findByText('All set!'); // sA succeeded → success phase with a failure note
    expect(screen.getByText('1 failed')).toBeInTheDocument();
    expect(screen.getByText(/Max B: YNAB 500/)).toBeInTheDocument(); // labeled by account
  });

  it('calls onImported with the session ids on "Back to dashboard"', async () => {
    const onImported = vi.fn();
    mocks.store.activeSessions = [sess('sA', 'Visa A', [approved('new-1')])];
    stubImport({
      sA: { status: 200, body: { created: 1, updated: 0, errors: [], duplicateImportIds: [] } },
    });

    render(
      <ImportDialog sessionIds={['sA']} open onOpenChange={vi.fn()} onImported={onImported} />
    );
    fireEvent.click(screen.getByRole('button', { name: /Import 1 Transaction/ }));
    await screen.findByText('All set!');
    fireEvent.click(screen.getByRole('button', { name: /Back to dashboard/ }));
    expect(onImported).toHaveBeenCalledWith(['sA']);
  });

  // Leaving the success step by ANY route is the close-the-loop signal — the caller closes
  // leftover sessions and navigates home. Only the button fired it before, so Escape left those
  // sessions open and the dashboard still flagging them. (Outside-click is not a route: Radix
  // AlertDialog blocks pointer-outside dismissal by design.)
  it('fires onImported when the success step is dismissed with Escape', async () => {
    const onImported = vi.fn();
    const onOpenChange = vi.fn();
    mocks.store.activeSessions = [sess('sA', 'Visa A', [approved('new-1')])];
    stubImport({
      sA: { status: 200, body: { created: 1, updated: 0, errors: [], duplicateImportIds: [] } },
    });

    render(
      <ImportDialog sessionIds={['sA']} open onOpenChange={onOpenChange} onImported={onImported} />
    );
    fireEvent.click(screen.getByRole('button', { name: /Import 1 Transaction/ }));
    await screen.findByText('All set!');
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });

    expect(onImported).toHaveBeenCalledWith(['sA']);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  // /review passes "the sessions with an approved row". A reload after the import (the page's
  // window-focus refresh) turns those rows `imported`, so that list becomes empty while the
  // success step is still open. The dialog used to render nothing then, and the caller never
  // heard that the import was done: the person stayed on a review of imported rows.
  it('keeps the success step, and still reports the import, when a reload empties its sessions', async () => {
    const onImported = vi.fn();
    mocks.store.activeSessions = [sess('sA', 'Visa A', [approved('new-1')])];
    stubImport({
      sA: { status: 200, body: { created: 1, updated: 0, errors: [], duplicateImportIds: [] } },
    });

    const { rerender } = render(
      <ImportDialog sessionIds={['sA']} open onOpenChange={vi.fn()} onImported={onImported} />
    );
    fireEvent.click(screen.getByRole('button', { name: /Import 1 Transaction/ }));
    await screen.findByText('All set!');

    mocks.store.activeSessions = [
      sess('sA', 'Visa A', [{ ...approved('new-1'), reviewStatus: 'imported' }]),
    ];
    rerender(<ImportDialog sessionIds={[]} open onOpenChange={vi.fn()} onImported={onImported} />);

    expect(screen.getByText('All set!')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Back to dashboard/ }));
    expect(onImported).toHaveBeenCalledWith(['sA']);
  });

  it('does NOT fire onImported when the CONFIRM step is dismissed with Escape (nothing ran)', () => {
    const onImported = vi.fn();
    const onOpenChange = vi.fn();
    mocks.store.activeSessions = [sess('sA', 'Visa A', [approved('new-1')])];
    render(
      <ImportDialog sessionIds={['sA']} open onOpenChange={onOpenChange} onImported={onImported} />
    );
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    // The close itself must have happened — otherwise this would also pass with Escape dead.
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onImported).not.toHaveBeenCalled();
  });
});

describe('ImportDialog — set-mode refreshes the store after a partial import', () => {
  it('reloads the review sessions when some rows failed, so imported rows read imported', async () => {
    mocks.store.activeSessions = [
      sess('sA', 'Visa A', [approved('new-1')]),
      sess('sB', 'Max B', [approved('new-1')]),
    ];
    mocks.store.reviewScope = ['acct-sA', 'acct-sB'];
    // The server's truth after the import: sA's row is imported.
    mocks.store.fetchSessionsForReview.mockImplementation(async () => {
      mocks.store.activeSessions = [
        sess('sA', 'Visa A', [{ ...approved('new-1'), reviewStatus: 'imported' }]),
        sess('sB', 'Max B', [approved('new-1')]),
      ];
    });
    stubImport({
      sA: { status: 200, body: { created: 1, updated: 0, errors: [], duplicateImportIds: [] } },
      sB: { status: 500, body: { error: 'YNAB 500' } },
    });

    render(<ImportDialog sessionIds={['sA', 'sB']} open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Import 2 Transactions/ }));
    await screen.findByText('All set!');

    expect(mocks.store.fetchSessionsForReview).toHaveBeenCalledWith(['acct-sA', 'acct-sB']);
    const rows = itemAt(mocks.store.activeSessions as SyncSession[], 0).newTransactions;
    expect(rows[0]?.reviewStatus).toBe('imported');
    // The result text keeps counting the accounts that were in this import.
    expect(screen.getByText('All set!').closest('div')).toHaveTextContent('across 2 accounts');
  });

  it('does not reload after a clean import (the page navigates away)', async () => {
    mocks.store.activeSessions = [sess('sA', 'Visa A', [approved('new-1')])];
    stubImport({
      sA: { status: 200, body: { created: 1, updated: 0, errors: [], duplicateImportIds: [] } },
    });

    render(<ImportDialog sessionIds={['sA']} open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Import 1 Transaction/ }));
    await screen.findByText('All set!');

    expect(mocks.store.fetchSessionsForReview).not.toHaveBeenCalled();
  });
});

describe('ImportDialog — duplicate import ids counted as skipped', () => {
  it('counts duplicatesSkipped from duplicateRowIds, not the raw duplicateImportIds length', async () => {
    mocks.store.activeSession = sess('solo', 'Solo', [approved('new-1'), approved('new-2')]);
    stubImport({
      solo: {
        status: 200,
        body: {
          created: 1,
          updated: 0,
          errors: [],
          duplicateImportIds: ['ys:visaCal:dup-1'],
          duplicateRowIds: ['new-2'],
        },
      },
    });

    render(<ImportDialog sessionId="solo" open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Import 2 Transactions/ }));

    await screen.findByText('Import Complete');
    expect(screen.getByText(/1 duplicates skipped/)).toBeInTheDocument();
  });

  it('falls back to duplicateImportIds when an older stub omits duplicateRowIds', async () => {
    mocks.store.activeSession = sess('solo', 'Solo', [approved('new-1'), approved('new-2')]);
    stubImport({
      solo: {
        status: 200,
        body: {
          created: 1,
          updated: 0,
          errors: [],
          duplicateImportIds: ['ys:visaCal:dup-1'],
        },
      },
    });

    render(<ImportDialog sessionId="solo" open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Import 2 Transactions/ }));

    await screen.findByText('Import Complete');
    expect(screen.getByText(/1 duplicates skipped/)).toBeInTheDocument();
  });

  it('names each row YNAB refused as a duplicate, says why, and that it is ignored now', async () => {
    mocks.store.activeSession = sess('solo', 'Solo', [
      approved('new-1'),
      { ...approved('new-2'), payeeName: 'Book Nook' },
    ]);
    stubImport({
      solo: {
        status: 200,
        body: {
          created: 1,
          updated: 0,
          errors: [],
          duplicateImportIds: ['ys:visaCal:dup-1'],
          duplicateRowIds: ['new-2'],
        },
      },
    });

    render(<ImportDialog sessionId="solo" open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Import 2 Transactions/ }));

    await screen.findByText('Import Complete');
    const note = screen.getByText(DUPLICATE_IMPORT_ID_NOTE, { exact: false });
    expect(note).toHaveTextContent('Book Nook');
    expect(note).toHaveTextContent(/ignored from now on/i);
    expect(note).not.toHaveTextContent('Shop');
  });

  it('says nothing about duplicates when there were none', async () => {
    mocks.store.activeSession = sess('solo', 'Solo', [approved('new-1')]);
    stubImport({
      solo: { status: 200, body: { created: 1, updated: 0, errors: [], duplicateRowIds: [] } },
    });

    render(<ImportDialog sessionId="solo" open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Import 1 Transaction/ }));

    await screen.findByText('Import Complete');
    expect(screen.queryByText(DUPLICATE_IMPORT_ID_NOTE, { exact: false })).not.toBeInTheDocument();
  });
});

describe('ImportDialog — approved-but-not-ready rows are excluded and surfaced', () => {
  it('excludes a not-ready row from the confirm count and shows a warning line', () => {
    mocks.store.activeSessions = [sess('sA', 'Visa A', [approved('new-1'), notReadyRow('new-2')])];

    render(<ImportDialog sessionIds={['sA']} open onOpenChange={vi.fn()} />);

    expect(screen.getByRole('button', { name: /Import 1 Transaction/ })).toBeInTheDocument();
    expect(screen.getByText(/1 approved row isn't ready/)).toBeInTheDocument();
  });

  it('does not send a request for the not-ready row (single row, all not-ready)', async () => {
    mocks.store.activeSessions = [sess('sA', 'Visa A', [notReadyRow('new-2')])];
    stubImport({});

    render(<ImportDialog sessionIds={['sA']} open onOpenChange={vi.fn()} />);

    expect(screen.getByRole('button', { name: /Import 0 Transactions/ })).toBeDisabled();
  });
});

describe('ImportDialog — YNAB may have the rows but the review was not saved', () => {
  const lostSave = (flags: { ynabWritten?: true; ynabMayHaveWritten?: true }) => ({
    status: 500,
    body: { error: 'Imported to YNAB but the session could not be saved', ...flags },
  });

  it.each([{ ynabWritten: true as const }, { ynabMayHaveWritten: true as const }])(
    'single session, %o: no Retry, and says not to import again but to sync',
    async (flags) => {
      mocks.store.activeSession = sess('solo', 'Solo', [approved('new-1')]);
      stubImport({ solo: lostSave(flags) });

      render(<ImportDialog sessionId="solo" open onOpenChange={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: /Import 1 Transaction/ }));

      await screen.findByText('Import Failed');
      expect(screen.getByText(DO_NOT_REIMPORT_TEXT)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();

      // Back on the confirm step, Import stays off and the text stays.
      fireEvent.click(screen.getByRole('button', { name: /Back to Review/ }));
      expect(screen.getByRole('button', { name: /Import 1 Transaction/ })).toBeDisabled();
      expect(screen.getByText(DO_NOT_REIMPORT_TEXT)).toBeInTheDocument();
    }
  );

  it('set mode: when every account failed and one lost its save, no Retry, and the text says why', async () => {
    mocks.store.activeSessions = [
      sess('sA', 'Visa A', [approved('new-1')]),
      sess('sB', 'Max B', [approved('new-1')]),
    ];
    stubImport({
      sA: { status: 500, body: { error: 'Failed to import transactions' } },
      sB: lostSave({ ynabMayHaveWritten: true }),
    });

    render(<ImportDialog sessionIds={['sA', 'sB']} open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Import 2 Transactions/ }));

    await screen.findByText('Import Failed');
    expect(screen.getByText(DO_NOT_REIMPORT_TEXT)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('set mode: when another account succeeded, the summary still says not to import again', async () => {
    mocks.store.activeSessions = [
      sess('sA', 'Visa A', [approved('new-1')]),
      sess('sB', 'Max B', [approved('new-1')]),
    ];
    stubImport({
      sA: { status: 200, body: { created: 1, updated: 0, errors: [], duplicateRowIds: [] } },
      sB: lostSave({ ynabWritten: true }),
    });

    render(<ImportDialog sessionIds={['sA', 'sB']} open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Import 2 Transactions/ }));

    await screen.findByText('All set!');
    expect(screen.getByText(DO_NOT_REIMPORT_TEXT)).toBeInTheDocument();
  });

  it('a plain failure (no such flag) still offers Retry', async () => {
    mocks.store.activeSession = sess('solo', 'Solo', [approved('new-1')]);
    stubImport({ solo: { status: 500, body: { error: 'Failed to import transactions' } } });

    render(<ImportDialog sessionId="solo" open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Import 1 Transaction/ }));

    await screen.findByText('Import Failed');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText(DO_NOT_REIMPORT_TEXT)).not.toBeInTheDocument();
  });
});

describe('ImportDialog — single-session (unchanged)', () => {
  it('imports the one session and shows the original "Import Complete" success', async () => {
    mocks.store.activeSession = sess('solo', 'Solo', [approved('new-1')]);
    stubImport({
      solo: { status: 200, body: { created: 1, updated: 0, errors: [], duplicateImportIds: [] } },
    });

    render(<ImportDialog sessionId="solo" open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Import 1 Transaction/ }));

    await screen.findByText('Import Complete');
    expect(mocks.store.fetchSession).toHaveBeenCalledWith('solo'); // single-session refresh preserved
    expect(screen.getByRole('button', { name: /Back to Sessions/ })).toBeInTheDocument();
  });
});

describe('ImportDialog — success wording in a demo', () => {
  function importOne() {
    mocks.store.activeSession = sess('solo', 'Solo', [approved('new-1')]);
    stubImport({
      solo: { status: 200, body: { created: 1, updated: 0, errors: [], duplicateImportIds: [] } },
    });
  }

  it('does not offer Open YNAB in a demo and says where the rows went', async () => {
    importOne();
    render(
      <DemoModeProvider value>
        <ImportDialog sessionId="solo" open onOpenChange={vi.fn()} />
      </DemoModeProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: /Import 1 Transaction/ }));
    await screen.findByText('Import Complete');
    expect(screen.queryByText('Open YNAB')).not.toBeInTheDocument();
    expect(screen.getByText(/stand-in budget, not to YNAB/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Back to Sessions/ })).toBeInTheDocument();
  });

  it('offers Open YNAB outside a demo, with no stand-in note', async () => {
    importOne();
    render(<ImportDialog sessionId="solo" open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Import 1 Transaction/ }));
    await screen.findByText('Import Complete');
    expect(screen.getByText('Open YNAB')).toBeInTheDocument();
    expect(screen.queryByText(/stand-in budget/)).not.toBeInTheDocument();
  });
});

describe('ImportDialog — what the captures had to say reaches the review notices (DECISIONS #134)', () => {
  afterEach(() => useJourneyStore.setState({ reviewNotices: [] }));

  it('keeps a store notice from any account, shown until dismissed', async () => {
    mocks.store.activeSessions = [
      sess('sA', 'Visa A', [approved('new-1')]),
      sess('sB', 'Max B', [approved('new-1')]),
    ];
    const ok = { created: 1, updated: 0, errors: [], duplicateImportIds: [], duplicateRowIds: [] };
    stubImport({
      sA: {
        status: 200,
        body: {
          ...ok,
          storeNotices: [
            {
              store: 'ledger',
              kind: 'set-aside',
              keptPath: 'data/backups/sync-decisions.set-aside-2026-02-01T10-00-00-000Z.json',
            },
          ],
        },
      },
      sB: {
        status: 200,
        body: { ...ok, storeNotices: [{ store: 'ledger', kind: 'capture-failed' }] },
      },
    });

    render(
      <>
        <ReviewNotices />
        <ImportDialog sessionIds={['sA', 'sB']} open onOpenChange={vi.fn()} />
      </>
    );
    fireEvent.click(screen.getByRole('button', { name: /Import 2 Transactions/ }));
    await screen.findByText('All set!');

    expect(
      useJourneyStore
        .getState()
        .reviewNotices.map((n) => (n.kind === 'store' ? n.notice.kind : n.kind))
    ).toEqual(['set-aside', 'capture-failed']);
    // Not inside the dialog: the page's own notice, which outlives it.
    const notice = screen.getByRole('alert', { hidden: true });
    expect(notice).toHaveTextContent('Part of a review was not recorded');
    expect(notice).toHaveTextContent(
      'data/backups/sync-decisions.set-aside-2026-02-01T10-00-00-000Z.json'
    );
  });

  it('adds nothing for an answer without notices', async () => {
    mocks.store.activeSession = sess('solo', 'Solo', [approved('new-1')]);
    stubImport({
      solo: { status: 200, body: { created: 1, updated: 0, errors: [], duplicateImportIds: [] } },
    });

    render(<ImportDialog sessionId="solo" open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Import 1 Transaction/ }));
    await screen.findByText('Import Complete');

    expect(useJourneyStore.getState().reviewNotices).toEqual([]);
  });
});
