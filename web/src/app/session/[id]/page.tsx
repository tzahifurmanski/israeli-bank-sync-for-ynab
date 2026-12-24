'use client';

import { useEffect, useMemo, useCallback, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useSessionStore } from '@/stores/session-store';
import { rowIsApprovable } from '@sync/matcher';
import { isSessionDone } from '@sync/types';
import { rowIsReadOnly } from '@sync/review-table-view';
import { getSessionView, reviewSections } from '@sync/review-merge';
import { useKeyboardNav } from '@/hooks/use-keyboard-nav';
import type { RowEditorKind, RowEditorRequest } from '@/hooks/use-row-editor-request';
import { useRefreshOnFocus } from '@/hooks/use-refresh-on-focus';
import { useCategoryPropagation } from '@/hooks/use-category-propagation';
import { ReviewHeader } from '@/components/review/review-header';
import { FilterBar } from '@/components/review/filter-bar';
import { TransactionTable } from '@/components/review/transaction-table';
import { ImportDialog } from '@/components/import/import-dialog';
import { FinishReviewDialog } from '@/components/review/finish-review-dialog';
import { IgnoredRowsSection } from '@/components/review/ignored-rows-section';
import { ReviewNotices } from '@/components/review/review-notices';
import { ShortcutsDialog } from '@/components/review/shortcuts-dialog';

/** This table addresses rows by bare rowId (no cross-session ambiguity to resolve). */
const rowKey = (_sessionId: string, rowId: string) => rowId;

export default function SessionPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const activeSession = useSessionStore((s) => s.activeSession);
  const loading = useSessionStore((s) => s.loading);
  const error = useSessionStore((s) => s.error);
  const fetchSession = useSessionStore((s) => s.fetchSession);
  const refreshLoadedSessions = useSessionStore((s) => s.refreshLoadedSessions);
  const filter = useSessionStore((s) => s.filter);
  const collapsed = useSessionStore((s) => s.collapsedSections);
  const sort = useSessionStore((s) => s.sort);
  const search = useSessionStore((s) => s.search);
  const [importOpen, setImportOpen] = useState(false);
  const [finishOpen, setFinishOpen] = useState(false);

  useEffect(() => {
    if (params.id) {
      void fetchSession(params.id);
    }
  }, [params.id, fetchSession]);
  // Coming back to the tab reloads it, so it shows what an agent proposed meanwhile.
  useRefreshOnFocus(refreshLoadedSessions);

  // The pure view on the store's inputs, as the multi-account path calls getMergedView.
  const { newTransactions, pendingUpdates } = useMemo(
    () => getSessionView(activeSession, { filter, sort, search }),
    [activeSession, filter, sort, search]
  );

  const rowIds = useMemo(
    () =>
      reviewSections(newTransactions, pendingUpdates, sort)
        .filter((section) => !collapsed.has(section.title))
        .flatMap((section) => section.rows.map((row) => row.rowId)),
    [newTransactions, pendingUpdates, sort, collapsed]
  );

  const updateTransaction = useSessionStore((s) => s.updateTransaction);
  const onUndo = useSessionStore((s) => (s.lastStatus ? s.undoLastStatus : undefined));
  const restoreIgnoredRow = useSessionStore((s) => s.restoreIgnoredRow);
  const propagateCategory = useCategoryPropagation(rowKey);

  const handleToggleApprove = useCallback(
    (rowId: string) => {
      if (!activeSession) return;
      const allRows = [...activeSession.newTransactions, ...activeSession.pendingUpdates];
      const row = allRows.find((r) => r.rowId === rowId);
      // A finished review and an imported row take no status change: the keyboard
      // must not send one the server would refuse.
      if (!row || rowIsReadOnly(row.reviewStatus, isSessionDone(activeSession.status))) return;
      if (row.reviewStatus === 'approved') {
        void updateTransaction(activeSession.id, rowId, { reviewStatus: 'pending' });
      } else if (rowIsApprovable(row, { categories: activeSession.categories })) {
        // Approving a categorized row is the signal to spread that category to the other
        // rows for the same expense. Sequenced after the approve so the PATCH order is
        // deterministic; un-approving deliberately does not un-spread (Undo does).
        const sessionId = activeSession.id;
        void updateTransaction(sessionId, rowId, { reviewStatus: 'approved' }).then((saved) => {
          if (saved) void propagateCategory(sessionId, rowId);
        });
      }
    },
    [activeSession, updateTransaction, propagateCategory]
  );

  const handleToggleSkip = useCallback(
    (rowId: string) => {
      if (!activeSession) return;
      const allRows = [...activeSession.newTransactions, ...activeSession.pendingUpdates];
      const row = allRows.find((r) => r.rowId === rowId);
      if (!row || rowIsReadOnly(row.reviewStatus, isSessionDone(activeSession.status))) return;
      if (row.reviewStatus === 'skipped') {
        void updateTransaction(activeSession.id, rowId, { reviewStatus: 'pending' });
      } else {
        void updateTransaction(activeSession.id, rowId, { reviewStatus: 'skipped' });
      }
    },
    [activeSession, updateTransaction]
  );

  const handleFocusSearch = useCallback(() => {
    const el = document.querySelector('[data-search-input]') as HTMLInputElement;
    el?.focus();
  }, []);

  const [editorRequest, setEditorRequest] = useState<RowEditorRequest | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  const requestEditor = useCallback(
    (rowId: string, kind: RowEditorKind) => {
      if (!activeSession) return;
      const allRows = [...activeSession.newTransactions, ...activeSession.pendingUpdates];
      const row = allRows.find((r) => r.rowId === rowId);
      if (!row || rowIsReadOnly(row.reviewStatus, isSessionDone(activeSession.status))) return;
      setEditorRequest({ key: rowId, kind });
    },
    [activeSession]
  );

  const { focusedRowId } = useKeyboardNav(rowIds, {
    onUndo,
    onToggleApprove: handleToggleApprove,
    onToggleSkip: handleToggleSkip,
    onOpenCategoryPicker: (id) => requestEditor(id, 'category'),
    onEditPayee: (id) => requestEditor(id, 'payee'),
    onEditMemo: (id) => requestEditor(id, 'memo'),
    onMakeTransfer: (id) => requestEditor(id, 'transfer'),
    onOpenSplitEditor: (id) => requestEditor(id, 'split'),
    onOpenShortcutsHelp: () => setShortcutsOpen(true),
    onFocusSearch: handleFocusSearch,
  });

  if (loading && !activeSession) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="h-6 w-6 border-2 border-primary border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen text-center">
        <p className="text-error font-medium">Failed to load session</p>
        <p className="text-sm text-text-muted mt-1">{error}</p>
      </div>
    );
  }

  if (!activeSession) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <p className="text-text-muted">Session not found</p>
      </div>
    );
  }

  // `/sessions` links finished sessions here too. Such a session cannot change (DECISIONS #71),
  // so the page offers nothing the server would refuse: no editor, approval, ignore, bulk
  // action, import or finish. Un-ignore stays: it releases the ledger entry.
  const readOnly = isSessionDone(activeSession.status);

  return (
    <div className="min-h-screen">
      <ReviewHeader
        onImport={() => setImportOpen(true)}
        onFinish={() => setFinishOpen(true)}
        readOnly={readOnly}
      />
      <ReviewNotices className="max-w-7xl px-6 pt-4" />
      <div className="max-w-7xl mx-auto">
        <FilterBar readOnly={readOnly} onOpenShortcuts={() => setShortcutsOpen(true)} />
        <TransactionTable
          readOnly={readOnly}
          focusedRowId={focusedRowId}
          editorRequest={editorRequest}
          onEditorRequestConsumed={() => setEditorRequest(null)}
          onToggleApprove={handleToggleApprove}
          onToggleSkip={handleToggleSkip}
          onCategoryPicked={propagateCategory}
        />
        <IgnoredRowsSection
          items={(activeSession.ignoredRows ?? []).map((entry) => ({
            sessionId: activeSession.id,
            entry,
          }))}
          onRestore={(sessionId, rowId) => void restoreIgnoredRow(sessionId, rowId)}
          finished={readOnly}
        />
      </div>
      {!readOnly && (
        <>
          <ImportDialog
            sessionId={activeSession.id}
            open={importOpen}
            onOpenChange={setImportOpen}
          />
          <FinishReviewDialog
            sessionIds={[activeSession.id]}
            rows={[...activeSession.newTransactions, ...activeSession.pendingUpdates]}
            open={finishOpen}
            onOpenChange={setFinishOpen}
            onFinished={() => router.push('/')}
          />
        </>
      )}
      <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
    </div>
  );
}
