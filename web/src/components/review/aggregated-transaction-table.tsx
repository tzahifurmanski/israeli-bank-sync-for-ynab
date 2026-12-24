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
import { gid as toGid } from '@sync/review-merge';
import type { RowEditorRequest } from '@/hooks/use-row-editor-request';
import type { TaggedCandidate, TaggedPendingUpdate } from '@sync/review-merge';
import type { SyncSession } from '@sync/types';

/**
 * Multi-account review table. Mirrors the single-session `TransactionTable`
 * (same fixed columns / sections / conf-edge styling, reusing the SAME restyled
 * row components), keys every row by its composite `gid`, and passes each row its
 * OWN session's categories/payees/provider so rows from different accounts render
 * correctly. Selection + bulk go through the review-scoped store actions (gid-aware).
 *
 * Feeds from the rows `/review` hands it (the merged view is computed once
 * there and shared with the keyboard nav) — it no longer re-derives the merged
 * view from its own store subscriptions, which used to mean two computations per
 * change and two places that had to agree on the row order the keyboard nav uses.
 */
interface AggregatedTransactionTableProps {
  newTransactions: TaggedCandidate[];
  pendingUpdates: TaggedPendingUpdate[];
  focusedGid: string | null;
  /** See `TransactionTable`'s doc — same keyboard `Enter` seam, gid-keyed. */
  openEditorKey?: string | null | undefined;
  onEditorConsumed?: (() => void) | undefined;
  editorRequest?: RowEditorRequest | null | undefined;
  onEditorRequestConsumed?: (() => void) | undefined;
  onOpenCategoryPicker?: ((gid: string) => void) | undefined;
  onEditPayee?: ((gid: string) => void) | undefined;
  onToggleApprove?: ((gid: string) => void) | undefined;
  onToggleSkip?: ((gid: string) => void) | undefined;
  /** See `TransactionRow`'s `onCategoryPicked`. */
  onCategoryPicked?: ((sessionId: string, rowId: string) => void) | undefined;
}

export function AggregatedTransactionTable({
  newTransactions,
  pendingUpdates,
  focusedGid,
  openEditorKey,
  onEditorConsumed,
  editorRequest,
  onEditorRequestConsumed,
  onOpenCategoryPicker,
  onEditPayee,
  onToggleApprove,
  onToggleSkip,
  onCategoryPicked,
}: AggregatedTransactionTableProps) {
  const activeSessions = useSessionStore((s) => s.activeSessions);
  const selectedRows = useSessionStore((s) => s.selectedRows);
  const selectAllVisibleReview = useSessionStore((s) => s.selectAllVisibleReview);
  const bulkApproveSelectedReview = useSessionStore((s) => s.bulkApproveSelectedReview);
  const bulkSkipSelectedReview = useSessionStore((s) => s.bulkSkipSelectedReview);
  const bulkSetCategorySelectedReview = useSessionStore((s) => s.bulkSetCategorySelectedReview);
  const clearSelection = useSessionStore((s) => s.clearSelection);
  const notification = useSessionStore((s) => s.notification);

  // Per-row session lookup (for categories / payees / provider).
  const sessionsById = useMemo(() => {
    const m = new Map<string, SyncSession>();
    for (const s of activeSessions) m.set(s.id, s);
    return m;
  }, [activeSessions]);

  // For the bulk "Set category" picker: the first selected row's session supplies the category
  // list, and one selected outflow greys out income-only categories.
  const bulkPicker = useMemo(() => {
    if (selectedRows.size === 0) return { categories: undefined, amount: -1 };
    let categories: SyncSession['categories'] | undefined;
    let anyOutflow = false;
    for (const s of activeSessions) {
      for (const r of [...s.newTransactions, ...s.pendingUpdates]) {
        if (!selectedRows.has(toGid(s.id, r.rowId))) continue;
        categories ??= s.categories;
        if (r.provider.amount < 0) anyOutflow = true;
      }
    }
    return { categories, amount: anyOutflow ? -1 : 1 };
  }, [activeSessions, selectedRows]);

  const hasNew = newTransactions.length > 0;
  const hasPending = pendingUpdates.length > 0;

  if (!hasNew && !hasPending) {
    return (
      <div className="px-6 py-16 text-center text-text-muted text-sm">
        No transactions match the current filter
      </div>
    );
  }

  const allVisibleGids = [
    ...newTransactions.map((t) => toGid(t.__sessionId, t.rowId)),
    ...pendingUpdates.map((t) => toGid(t.__sessionId, t.rowId)),
  ];
  const allSelected = allVisibleGids.length > 0 && allVisibleGids.every((g) => selectedRows.has(g));
  const someSelected = allVisibleGids.some((g) => selectedRows.has(g));

  const th = 'p-2 text-xs font-medium uppercase tracking-wider text-text-secondary';
  const headerCells = (
    <tr className="border-b border-border">
      <th className={th}>
        <Checkbox
          checked={allSelected ? true : someSelected ? 'indeterminate' : false}
          onCheckedChange={() => selectAllVisibleReview()}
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
        {/* Bulk action toolbar (gid-aware review variants) */}
        {selectedRows.size > 0 && (
          <div className="sticky top-14 z-30 flex items-center gap-3 px-4 py-2 mb-2 rounded-lg bg-surface-raised border border-border shadow-sm">
            <span className="text-sm text-text-secondary font-medium">
              {selectedRows.size} selected
            </span>
            <button
              onClick={() => bulkApproveSelectedReview()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium border border-success/40 text-success hover:bg-success/10 transition-colors"
            >
              <Check className="h-3.5 w-3.5" />
              Approve Selected
            </button>
            <BulkCategoryButton
              categories={bulkPicker.categories}
              amount={bulkPicker.amount}
              onPick={bulkSetCategorySelectedReview}
            />
            <button
              onClick={() => bulkSkipSelectedReview()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium border border-error/40 text-error hover:bg-error/10 transition-colors"
            >
              <X className="h-3.5 w-3.5" />
              Ignore Selected
            </button>
            <button
              onClick={() => clearSelection()}
              className="ml-auto text-sm text-text-muted hover:text-text-secondary"
            >
              Clear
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
                  {newTransactions.map((row) => {
                    const g = toGid(row.__sessionId, row.rowId);
                    const session = sessionsById.get(row.__sessionId);
                    return (
                      <TransactionRow
                        key={g}
                        row={row}
                        gid={g}
                        focused={focusedGid === g}
                        sessionId={row.__sessionId}
                        provider={session?.provider}
                        accountName={session?.ynabAccountName}
                        categories={session?.categories}
                        existingPayees={session?.existingPayees}
                        payeeCategoryMap={session?.payeeCategoryMap}
                        currentAccountId={session?.ynabAccountId}
                        openEditorKey={openEditorKey}
                        onEditorConsumed={onEditorConsumed}
                        editorRequest={editorRequest}
                        onEditorRequestConsumed={onEditorRequestConsumed}
                        onOpenCategoryPicker={onOpenCategoryPicker}
                        onEditPayee={onEditPayee}
                        onToggleApprove={onToggleApprove}
                        onToggleSkip={onToggleSkip}
                        onCategoryPicked={onCategoryPicked}
                      />
                    );
                  })}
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
                  {pendingUpdates.map((row) => {
                    const g = toGid(row.__sessionId, row.rowId);
                    const session = sessionsById.get(row.__sessionId);
                    return (
                      <PendingUpdateRow
                        key={g}
                        row={row}
                        gid={g}
                        focused={focusedGid === g}
                        sessionId={row.__sessionId}
                        provider={session?.provider}
                        accountName={session?.ynabAccountName}
                        categories={session?.categories}
                        existingPayees={session?.existingPayees}
                        payeeCategoryMap={session?.payeeCategoryMap}
                        currentAccountId={session?.ynabAccountId}
                        openEditorKey={openEditorKey}
                        onEditorConsumed={onEditorConsumed}
                        editorRequest={editorRequest}
                        onEditorRequestConsumed={onEditorRequestConsumed}
                        onOpenCategoryPicker={onOpenCategoryPicker}
                        onEditPayee={onEditPayee}
                        onToggleApprove={onToggleApprove}
                        onToggleSkip={onToggleSkip}
                        onCategoryPicked={onCategoryPicked}
                      />
                    );
                  })}
                </tbody>
              </table>
            </div>
          </SectionHeader>
        )}
      </div>
    </TooltipProvider>
  );
}
