'use client';

import { useMemo } from 'react';
import { Check, X } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useSessionStore } from '@/stores/session-store';
import { TransactionRow } from './transaction-row';
import { PendingUpdateRow } from './pending-update-row';
import { SectionHeader } from './section-header';
import { BulkCategoryButton } from './bulk-category-button';
import { ReviewColGroup, REVIEW_MAX_WIDTH } from './review-layout';
import { getSessionView } from '@sync/review-merge';
import type { RowEditorRequest } from '@/hooks/use-row-editor-request';
import type { SyncSessionCategory, PayeeCategoryMapping } from '@sync/types';

interface TransactionTableProps {
  focusedRowId: string | null;
  /**
   * Optional per-render row data sources. Omitted on the single-session screen
   * (rows fall back to `activeSession`); the multi-account table passes
   * them so rows can render data from different sessions.
   */
  categories?: SyncSessionCategory[] | undefined;
  existingPayees?: string[] | undefined;
  payeeCategoryMap?: PayeeCategoryMapping[] | undefined;
  /** The row key (`gid ?? rowId`) whose split editor the keyboard `Enter` seam should open —
   *  a no-op for a row that isn't a split/suggestion. Threaded to every row; only the
   *  ONE matching row reacts. */
  openEditorKey?: string | null | undefined;
  onEditorConsumed?: (() => void) | undefined;
  editorRequest?: RowEditorRequest | null | undefined;
  onEditorRequestConsumed?: (() => void) | undefined;
  onOpenCategoryPicker?: ((rowId: string) => void) | undefined;
  onEditPayee?: ((rowId: string) => void) | undefined;
  onToggleApprove?: ((rowId: string) => void) | undefined;
  onToggleSkip?: ((rowId: string) => void) | undefined;
  /** See `TransactionRow`'s `onCategoryPicked`. */
  onCategoryPicked?: ((sessionId: string, rowId: string) => void) | undefined;
  /** The session is finished (`isSessionDone`): no row, bulk action or selection can change
   *  anything, so none is offered. */
  readOnly?: boolean | undefined;
}

export function TransactionTable({
  focusedRowId,
  categories,
  existingPayees,
  payeeCategoryMap,
  openEditorKey,
  onEditorConsumed,
  editorRequest,
  onEditorRequestConsumed,
  onOpenCategoryPicker,
  onEditPayee,
  onToggleApprove,
  onToggleSkip,
  onCategoryPicked,
  readOnly = false,
}: TransactionTableProps) {
  const activeSession = useSessionStore((s) => s.activeSession);
  const filter = useSessionStore((s) => s.filter);
  const sort = useSessionStore((s) => s.sort);
  const search = useSessionStore((s) => s.search);
  const selectedRows = useSessionStore((s) => s.selectedRows);
  const selectAllVisible = useSessionStore((s) => s.selectAllVisible);
  const bulkApproveSelected = useSessionStore((s) => s.bulkApproveSelected);
  const bulkSkipSelected = useSessionStore((s) => s.bulkSkipSelected);
  const bulkSetCategorySelected = useSessionStore((s) => s.bulkSetCategorySelected);
  const notification = useSessionStore((s) => s.notification);

  // The pure view on the store's inputs, as the multi-account path calls getMergedView.
  const { newTransactions, pendingUpdates } = useMemo(
    () => getSessionView(activeSession, { filter, sort, search }),
    [activeSession, filter, sort, search]
  );

  if (!activeSession) return null;

  const hasNew = newTransactions.length > 0;
  const hasPending = pendingUpdates.length > 0;

  if (!hasNew && !hasPending) {
    return (
      <div className="px-6 py-16 text-center text-text-muted text-sm">
        No transactions match the current filter
      </div>
    );
  }

  const allVisibleIds = [
    ...newTransactions.map((t) => t.rowId),
    ...pendingUpdates.map((t) => t.rowId),
  ];
  const allSelected = allVisibleIds.length > 0 && allVisibleIds.every((id) => selectedRows.has(id));
  const someSelected = allVisibleIds.some((id) => selectedRows.has(id));

  const th = 'p-2 text-xs font-medium uppercase tracking-wider text-text-secondary';
  const headerCells = (
    <tr className="border-b border-border">
      <th className={th}>
        <Checkbox
          checked={allSelected ? true : someSelected ? 'indeterminate' : false}
          disabled={readOnly}
          onCheckedChange={() => selectAllVisible()}
        />
      </th>
      <th className={th}>
        <span className="sr-only">Confidence</span>
      </th>
      <th className={th}>
        <span className="sr-only">Provider</span>
      </th>
      <th className={`${th} text-left`}>Date</th>
      <th className={`${th} text-right`}>Amount</th>
      <th className={`${th} text-left`}>Payee</th>
      <th className={`${th} text-left`}>Category</th>
      <th className={`${th} text-left`}>Memo</th>
      <th className={`${th} text-center`}>Actions</th>
    </tr>
  );

  return (
    <TooltipProvider>
      <div className={`${REVIEW_MAX_WIDTH} mx-auto px-6 pb-8`}>
        {/* Bulk action toolbar — never on a finished review, whose rows the server keeps */}
        {selectedRows.size > 0 && !readOnly && (
          <div className="sticky top-14 z-30 flex items-center gap-3 px-4 py-2 mb-2 rounded-lg bg-surface-raised border border-border shadow-sm">
            <span className="text-sm text-text-secondary font-medium">
              {selectedRows.size} selected
            </span>
            <button
              onClick={() => bulkApproveSelected(activeSession.id)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium border border-success/40 text-success hover:bg-success/10 transition-colors"
            >
              <Check className="h-3.5 w-3.5" />
              Approve Selected
            </button>
            <BulkCategoryButton
              categories={activeSession.categories}
              amount={
                [...activeSession.newTransactions, ...activeSession.pendingUpdates].some(
                  (r) => selectedRows.has(r.rowId) && r.provider.amount < 0
                )
                  ? -1
                  : 1
              }
              onPick={(categoryId, categoryName) =>
                bulkSetCategorySelected(activeSession.id, categoryId, categoryName)
              }
            />
            <button
              onClick={() => bulkSkipSelected(activeSession.id)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium border border-error/40 text-error hover:bg-error/10 transition-colors"
            >
              <X className="h-3.5 w-3.5" />
              Ignore Selected
            </button>
          </div>
        )}

        {/* Notification — also while rows are selected: a failure notice can land
            with a selection active (approveHighConfidenceReview never clears it; a
            single-row edit can fail with other rows checked) and must not expire unseen. */}
        {notification && (
          <div className="flex items-center gap-2 px-4 py-2 mb-2 rounded-lg bg-surface-raised border border-border text-sm text-text-secondary animate-in fade-in duration-200">
            {notification}
          </div>
        )}

        {hasNew && (
          <SectionHeader title="New Transactions" count={newTransactions.length}>
            <div className="overflow-x-auto">
              <table className="w-full text-sm table-fixed conf-edge">
                <ReviewColGroup />
                <thead>{headerCells}</thead>
                <tbody>
                  {newTransactions.map((row) => (
                    <TransactionRow
                      key={row.rowId}
                      row={row}
                      focused={focusedRowId === row.rowId}
                      sessionId={activeSession.id}
                      provider={activeSession.provider}
                      accountName={activeSession.ynabAccountName}
                      categories={categories}
                      existingPayees={existingPayees}
                      payeeCategoryMap={payeeCategoryMap}
                      openEditorKey={openEditorKey}
                      onEditorConsumed={onEditorConsumed}
                      editorRequest={editorRequest}
                      onEditorRequestConsumed={onEditorRequestConsumed}
                      onOpenCategoryPicker={onOpenCategoryPicker}
                      onEditPayee={onEditPayee}
                      onToggleApprove={onToggleApprove}
                      onToggleSkip={onToggleSkip}
                      onCategoryPicked={onCategoryPicked}
                      readOnly={readOnly}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </SectionHeader>
        )}

        {hasPending && (
          <SectionHeader title="Pending Updates" count={pendingUpdates.length}>
            <div className="overflow-x-auto">
              <table className="w-full text-sm table-fixed conf-edge">
                <ReviewColGroup />
                {!hasNew && <thead>{headerCells}</thead>}
                <tbody>
                  {pendingUpdates.map((row) => (
                    <PendingUpdateRow
                      key={row.rowId}
                      row={row}
                      focused={focusedRowId === row.rowId}
                      sessionId={activeSession.id}
                      provider={activeSession.provider}
                      accountName={activeSession.ynabAccountName}
                      categories={categories}
                      existingPayees={existingPayees}
                      payeeCategoryMap={payeeCategoryMap}
                      openEditorKey={openEditorKey}
                      onEditorConsumed={onEditorConsumed}
                      editorRequest={editorRequest}
                      onEditorRequestConsumed={onEditorRequestConsumed}
                      onOpenCategoryPicker={onOpenCategoryPicker}
                      onEditPayee={onEditPayee}
                      onToggleApprove={onToggleApprove}
                      onToggleSkip={onToggleSkip}
                      onCategoryPicked={onCategoryPicked}
                      readOnly={readOnly}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </SectionHeader>
        )}
      </div>
    </TooltipProvider>
  );
}
