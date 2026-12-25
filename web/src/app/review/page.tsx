'use client';

/* ============================================================
   /review?accounts=a,b — multi-account Review & cross-account Import.

   Scope (which accounts) is the durable `?accounts=` list of ynabAccountIds set
   by the dashboard / sync screen. On mount we load every NON-imported session in
   that scope, merge them into one aggregated table, and import them all from one
   sticky footer. The single-session screen (`/session/[id]`) is untouched — it
   keeps using `activeSession`; this screen uses the parallel `activeSessions`.
   ============================================================ */

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useSessionStore } from '@/stores/session-store';
import { useJourneyStore } from '@/stores/journey-store';
import { rowIsApprovable } from '@sync/matcher';
import { isSessionDone } from '@sync/types';
import { rowIsReadOnly } from '@sync/review-table-view';
import { useKeyboardNav } from '@/hooks/use-keyboard-nav';
import type { RowEditorKind, RowEditorRequest } from '@/hooks/use-row-editor-request';
import { useRefreshOnFocus } from '@/hooks/use-refresh-on-focus';
import { useCategoryPropagation } from '@/hooks/use-category-propagation';
import { ReviewContextHeader } from '@/components/review/review-context-header';
import { ReviewToolbar } from '@/components/review/review-toolbar';
import { AccountFilterChips } from '@/components/review/account-filter-chips';
import { AggregatedTransactionTable } from '@/components/review/aggregated-transaction-table';
import { ImportFooter } from '@/components/review/import-footer';
import { FinishReviewDialog } from '@/components/review/finish-review-dialog';
import { IgnoredRowsSection } from '@/components/review/ignored-rows-section';
import { ReviewNotices } from '@/components/review/review-notices';
import { ShortcutsDialog } from '@/components/review/shortcuts-dialog';
import { ImportDialog } from '@/components/import/import-dialog';
import { Button } from '@/components/ui/button';
import { fromFailedCloses, fromStoreNotices } from '@sync/review-notices';
import {
  accountSummaries,
  getMergedView,
  reviewSections,
  tabPredicate,
  parseGid,
  gid as toGid,
} from '@sync/review-merge';

function ReviewScreen() {
  const router = useRouter();
  const params = useSearchParams();
  const scope = useMemo(
    () =>
      (params.get('accounts') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    [params]
  );

  const activeSessions = useSessionStore((s) => s.activeSessions);
  const reviewScope = useSessionStore((s) => s.reviewScope);
  const accountFilter = useSessionStore((s) => s.accountFilter);
  const filter = useSessionStore((s) => s.filter);
  const collapsed = useSessionStore((s) => s.collapsedSections);
  const sort = useSessionStore((s) => s.sort);
  const search = useSessionStore((s) => s.search);
  const loading = useSessionStore((s) => s.loading);
  const fetchSessionsForReview = useSessionStore((s) => s.fetchSessionsForReview);
  const refreshLoadedSessions = useSessionStore((s) => s.refreshLoadedSessions);
  const setAccountFilter = useSessionStore((s) => s.setAccountFilter);
  const updateTransaction = useSessionStore((s) => s.updateTransaction);
  const onUndo = useSessionStore((s) => (s.lastStatus ? s.undoLastStatus : undefined));
  const closeSessions = useSessionStore((s) => s.closeSessions);
  const restoreIgnoredRow = useSessionStore((s) => s.restoreIgnoredRow);
  const setLastImportedScope = useJourneyStore((s) => s.setLastImportedScope);
  const addReviewNotices = useJourneyStore((s) => s.addReviewNotices);

  const [importOpen, setImportOpen] = useState(false);
  const [finishOpen, setFinishOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [editorRequest, setEditorRequest] = useState<RowEditorRequest | null>(null);

  // Load the scope's non-imported sessions on mount / when the scope changes.
  useEffect(() => {
    if (scope.length > 0) void fetchSessionsForReview(scope);
  }, [scope, fetchSessionsForReview]);
  // Coming back to the tab reloads them, so it shows what an agent proposed meanwhile.
  useRefreshOnFocus(refreshLoadedSessions);

  // The pure view function, called with the subscribed inputs — so the deps are the real
  // ones (the store's getMergedTransactions wraps the same call for non-React callers).
  const { newTransactions, pendingUpdates } = useMemo(
    () => getMergedView({ sessions: activeSessions, filter, sort, search, accountFilter }),
    [activeSessions, filter, sort, search, accountFilter]
  );

  // Flat gid[] (visible order) for keyboard navigation.
  const gids = useMemo(
    () =>
      reviewSections(newTransactions, pendingUpdates, sort)
        .filter((section) => !collapsed.has(section.title))
        .flatMap((section) => section.rows.map((row) => toGid(row.__sessionId, row.rowId))),
    [newTransactions, pendingUpdates, sort, collapsed]
  );

  const findRow = useCallback(
    (g: string) => {
      const { sessionId, rowId } = parseGid(g);
      const session = activeSessions.find((x) => x.id === sessionId);
      const row = session
        ? [...session.newTransactions, ...session.pendingUpdates].find((r) => r.rowId === rowId)
        : undefined;
      return { sessionId, rowId, row, session };
    },
    [activeSessions]
  );

  // This table addresses rows by composite gid (rowIds collide across sessions).
  const propagateCategory = useCategoryPropagation(toGid);

  const handleToggleApprove = useCallback(
    (g: string) => {
      const { sessionId, rowId, row, session } = findRow(g);
      // An imported row takes no status change; every session here is open.
      if (!row || rowIsReadOnly(row.reviewStatus, false)) return;
      if (row.reviewStatus === 'approved') {
        void updateTransaction(sessionId, rowId, { reviewStatus: 'pending' });
      } else if (rowIsApprovable(row, { categories: session?.categories })) {
        // Spread the category to the other rows for the same expense — across every loaded
        // account, not just the visible one. See `@sync/category-propagation`.
        void updateTransaction(sessionId, rowId, { reviewStatus: 'approved' }).then((saved) => {
          if (saved) void propagateCategory(sessionId, rowId);
        });
      }
    },
    [findRow, updateTransaction, propagateCategory]
  );

  const handleToggleSkip = useCallback(
    (g: string) => {
      const { sessionId, rowId, row } = findRow(g);
      if (!row || rowIsReadOnly(row.reviewStatus, false)) return;
      void updateTransaction(sessionId, rowId, {
        reviewStatus: row.reviewStatus === 'skipped' ? 'pending' : 'skipped',
      });
    },
    [findRow, updateTransaction]
  );

  const handleFocusSearch = useCallback(() => {
    document.querySelector<HTMLInputElement>('[data-search-input]')?.focus();
  }, []);

  const requestEditor = useCallback(
    (g: string, kind: RowEditorKind) => {
      const { row, session } = findRow(g);
      if (!row || !session || rowIsReadOnly(row.reviewStatus, isSessionDone(session.status))) {
        return;
      }
      setEditorRequest({ key: g, kind });
    },
    [findRow]
  );

  const { focusedRowId: focusedGid } = useKeyboardNav(gids, {
    onUndo,
    onToggleApprove: handleToggleApprove,
    onToggleSkip: handleToggleSkip,
    onOpenCategoryPicker: (g) => requestEditor(g, 'category'),
    onEditPayee: (g) => requestEditor(g, 'payee'),
    onEditMemo: (g) => requestEditor(g, 'memo'),
    onMakeTransfer: (g) => requestEditor(g, 'transfer'),
    onOpenSplitEditor: (g) => requestEditor(g, 'split'),
    onOpenShortcutsHelp: () => setShortcutsOpen(true),
    onFocusSearch: handleFocusSearch,
  });

  // Header context (full scope, stable across filters) + chips + toolbar counts.
  const allRows = useMemo(
    () => activeSessions.flatMap((s) => [...s.newTransactions, ...s.pendingUpdates]),
    [activeSessions]
  );
  const reviewedCount = allRows.filter((r) => r.reviewStatus !== 'pending').length;
  const summaries = useMemo(() => accountSummaries(activeSessions), [activeSessions]);
  // Rows ignored in an earlier finished review, across every in-scope account (the account
  // filter narrows these too, so a chip shows that account's ignored rows alone).
  const ignoredItems = useMemo(
    () =>
      activeSessions
        .filter((s) => accountFilter === null || s.ynabAccountId === accountFilter)
        .flatMap((s) =>
          (s.ignoredRows ?? []).map((entry) => ({
            sessionId: s.id,
            accountName: s.ynabAccountName,
            entry,
          }))
        ),
    [activeSessions, accountFilter]
  );

  // Tab counts respect the account chip (so they match the table) but ignore tab/search.
  const scopeRows = useMemo(
    () =>
      activeSessions.flatMap((s) =>
        accountFilter && s.ynabAccountId !== accountFilter
          ? []
          : [...s.newTransactions, ...s.pendingUpdates]
      ),
    [activeSessions, accountFilter]
  );
  const counts = useMemo(
    () => ({
      all: scopeRows.length,
      needsReview: scopeRows.filter((r) => tabPredicate(r, 'needs-review')).length,
      approved: scopeRows.filter((r) => tabPredicate(r, 'approved')).length,
    }),
    [scopeRows]
  );

  // Partition the scope once: sessions with ≥1 approved row need an import call; the rest
  // are never sent to the import endpoint, so importing alone would leave them open (and
  // the account flagged) — they get closed in the same flow.
  const { importIds, leftoverIds } = useMemo(() => {
    const withApproved: string[] = [];
    const withoutApproved: string[] = [];
    for (const s of activeSessions) {
      // A reload under the open import dialog (window focus) shows a just-imported session as
      // finished: it has nothing left to import or to close.
      if (isSessionDone(s.status)) continue;
      const approved =
        s.newTransactions.some((t) => t.reviewStatus === 'approved') ||
        s.pendingUpdates.some((t) => t.reviewStatus === 'approved');
      (approved ? withApproved : withoutApproved).push(s.id);
    }
    return { importIds: withApproved, leftoverIds: withoutApproved };
  }, [activeSessions]);

  if (scope.length === 0) {
    return (
      <div className="mx-auto max-w-[880px] px-7 py-24 text-center">
        <p className="text-lg font-semibold">No accounts selected</p>
        <p className="mt-1 text-sm text-text-secondary">
          Open Review from the dashboard to triage accounts with pending work.
        </p>
        <Button className="mt-5" onClick={() => router.push('/')}>
          Back to dashboard
        </Button>
      </div>
    );
  }

  if (loading && activeSessions.length === 0) {
    return (
      <div className="flex items-center justify-center py-32">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }

  if (!loading && activeSessions.length === 0) {
    return (
      <div className="mx-auto max-w-[880px] px-7 py-24 text-center">
        <p className="text-lg font-semibold">Nothing to review</p>
        <p className="mt-1 text-sm text-text-secondary">
          These accounts have no pending sync sessions — they may already be imported.
        </p>
        <Button className="mt-5" onClick={() => router.push('/')}>
          Back to dashboard
        </Button>
      </div>
    );
  }

  return (
    <div className="min-h-screen pb-24">
      <ReviewContextHeader
        total={allRows.length}
        accounts={summaries.length}
        reviewed={reviewedCount}
        account={summaries.length === 1 ? summaries[0] : undefined}
        onBack={() => router.push('/')}
      />
      <ReviewNotices className="max-w-7xl px-6 pt-4" />
      <AccountFilterChips
        summaries={summaries}
        accountFilter={accountFilter}
        onSelect={setAccountFilter}
      />
      <ReviewToolbar counts={counts} onOpenShortcuts={() => setShortcutsOpen(true)} />
      <AggregatedTransactionTable
        newTransactions={newTransactions}
        pendingUpdates={pendingUpdates}
        focusedGid={focusedGid}
        editorRequest={editorRequest}
        onEditorRequestConsumed={() => setEditorRequest(null)}
        onToggleApprove={handleToggleApprove}
        onToggleSkip={handleToggleSkip}
        onCategoryPicked={propagateCategory}
      />
      <div className="mx-auto max-w-7xl">
        <IgnoredRowsSection
          items={ignoredItems}
          onRestore={(sessionId, rowId) => void restoreIgnoredRow(sessionId, rowId)}
        />
      </div>
      <ImportFooter onImport={() => setImportOpen(true)} onFinish={() => setFinishOpen(true)} />
      <ImportDialog
        sessionIds={importIds}
        open={importOpen}
        onOpenChange={setImportOpen}
        onImported={() => {
          setLastImportedScope(reviewScope);
          // Sessions with nothing approved never reached the import endpoint, so close them
          // too — otherwise the journey ends on a dashboard that still flags those accounts.
          // The import is done, so a failed close does not hold the person here: it travels to
          // the dashboard as a review notice naming the account, the server's reason and what
          // to do, beside what the closes said about the ledger (DECISIONS #134). The
          // dashboard shows that account still waiting, and its review is where Finish review
          // retries the close.
          void closeSessions(leftoverIds)
            .then(({ storeNotices, failed }) =>
              addReviewNotices([...fromStoreNotices(storeNotices), ...fromFailedCloses(failed)])
            )
            .finally(() => router.push('/')); // dashboard re-fetches server truth
        }}
      />
      <FinishReviewDialog
        sessionIds={activeSessions.map((s) => s.id)}
        rows={allRows}
        open={finishOpen}
        onOpenChange={setFinishOpen}
        onFinished={() => {
          setLastImportedScope(reviewScope);
          router.push('/');
        }}
      />
      <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
    </div>
  );
}

export default function ReviewPage() {
  // useSearchParams() must sit under a Suspense boundary in the app router.
  return (
    <Suspense fallback={null}>
      <ReviewScreen />
    </Suspense>
  );
}
