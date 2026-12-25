'use client';

import { useState } from 'react';
import { Check, X } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { cn, stopRowKeys } from '@/lib/utils';
import { AgentProposalChip, StatusBadge } from './status-badge';
import { agentOwnsMemo, agentOwnsPayee } from '@sync/agent-proposal';
import { CategoryCell } from './category-cell';
import { MemoInput } from './memo-input';
import { PayeeAutocomplete } from '@/components/pickers/payee-autocomplete';
import { SplitEditorRow } from './split-editor-row';
import { useSessionStore } from '@/stores/session-store';
import { offerCategoryRuleForRow } from '@/hooks/use-category-rule-offer';
import { useRowEditorRequest, type RowEditorRequest } from '@/hooks/use-row-editor-request';
import { RowAccountTile } from './row-account-tile';
import { rowIsApprovable, expectedTotalMilliunits, generateImportId } from '@sync/matcher';
import { CLEAR_CATEGORY, CLEAR_TRANSFER, CLEAR_SPLIT } from '@sync/splits';
import { appendMemoDetails, formatAmount, formatTransactionDetails } from '@sync/money-format';
import { toMilliunits } from '@sync/milliunits';
import {
  formatReviewDate,
  confidenceMeterClass,
  categoryChip,
  importOutcomeNote,
  readOnlyRowLabel,
  rowIsReadOnly,
} from '@sync/review-table-view';
import type { SyncSessionCandidate, SyncSessionCategory, PayeeCategoryMapping } from '@sync/types';

/**
 * Confidence is shown as the row's left edge-bar (via `conf-edge` +
 * `row-confidence-*` on the table). Approved/skipped keep their own treatment:
 * approved reuses the high (emerald) bar — the green Approve button carries the
 * "approved" meaning — and skipped dims + strikes through. No `border-l-*` here:
 * under `conf-edge` it would double-draw against the inset bar.
 */
function getRowBackground(row: SyncSessionCandidate): string {
  if (row.reviewStatus === 'approved') return 'row-confidence-high';
  if (row.reviewStatus === 'skipped') return 'opacity-60';

  if (!row.categorySuggestion) return 'row-confidence-none';

  switch (row.categorySuggestion.confidence) {
    case 'high':
      return 'row-confidence-high';
    case 'medium':
      return 'row-confidence-medium';
    case 'low':
      return 'row-confidence-low';
    default:
      return 'row-confidence-none';
  }
}

interface TransactionRowProps {
  row: SyncSessionCandidate;
  focused: boolean;
  sessionId: string;
  /**
   * Globally-unique row key for the multi-account path (`${sessionId}::${rowId}`).
   * Omitted on the single-session screen → falls back to `row.rowId`, keeping
   * selection / focus / the `data-row-id` DOM hook byte-for-byte unchanged.
   * rowIds are only session-local, so the merged table MUST pass this.
   */
  gid?: string | undefined;
  /** Bank provider id for the row's monogram tile (falls back to the session). */
  provider?: string | undefined;
  /** The row's YNAB account name, shown on hovering the monogram tile (falls back to the session). */
  accountName?: string | undefined;
  /**
   * Row data sources. When omitted (the single-session `/session/[id]` path)
   * they fall back to `activeSession` from the store, keeping that screen
   * byte-for-byte unchanged. The multi-account table passes them per
   * row so the same component can render data from different sessions.
   */
  categories?: SyncSessionCategory[] | undefined;
  existingPayees?: string[] | undefined;
  payeeCategoryMap?: PayeeCategoryMapping[] | undefined;
  /** This row's own YNAB account id — excluded from the transfer picker (no self-transfer).
   *  Omitted on the single-session path → falls back to `activeSession.ynabAccountId`. */
  currentAccountId?: string | undefined;
  editorRequest?: RowEditorRequest | null | undefined;
  onEditorRequestConsumed?: (() => void) | undefined;
  onToggleApprove?: ((rowId: string) => void) | undefined;
  onToggleSkip?: ((rowId: string) => void) | undefined;
  /** A category was picked on this row and saved: the screen spreads it to the other rows of
   *  the same expense (`useCategoryPropagation`). Addressed by session + bare rowId. */
  onCategoryPicked?: ((sessionId: string, rowId: string) => void) | undefined;
  /**
   * The row's review is finished (`isSessionDone`): nothing on the row can change. An
   * imported row is read-only without it. Either way the row offers no editor, no Approve or
   * Ignore and no selection, since the server would refuse them all (DECISIONS #71).
   */
  readOnly?: boolean | undefined;
  /** Override the store's `detailsInMemo` preference (used by unit tests). */
  detailsInMemo?: boolean | undefined;
}

export function TransactionRow({
  row,
  focused,
  sessionId,
  gid,
  provider: providerProp,
  accountName: accountNameProp,
  categories: categoriesProp,
  existingPayees: existingPayeesProp,
  payeeCategoryMap: payeeCategoryMapProp,
  currentAccountId: currentAccountIdProp,
  editorRequest,
  onEditorRequestConsumed,
  onToggleApprove,
  onToggleSkip,
  onCategoryPicked,
  readOnly = false,
  detailsInMemo: detailsInMemoProp,
}: TransactionRowProps) {
  // Globally-unique key for selection / focus / DOM hooks; bare rowId on the
  // single-session path. Category/payee/memo edits intentionally keep the bare
  // rowId + sessionId — the store routes those by sessionId. A plain expression
  // (not a hook), moved above the hook calls below so it can feed the selection
  // selector.
  const key = gid ?? row.rowId;

  const updateTransaction = useSessionStore((s) => s.updateTransaction);
  const toggleRowSelection = useSessionStore((s) => s.toggleRowSelection);
  // A boolean, so a toggle elsewhere in the table does not re-render this row.
  const selected = useSessionStore((s) => s.selectedRows.has(key));
  const activeSession = useSessionStore((s) => s.activeSession);
  const transferAccounts = useSessionStore((s) => s.transferAccounts) ?? [];
  const fetchTransferAccounts = useSessionStore((s) => s.fetchTransferAccounts);

  // Local, per-element open/close state for this row's OWN split editor sub-row — NOT lifted
  // to the store: a store slice keyed by `rowId` would open both sessions' `new-1` rows at
  // once in the aggregated table (rowIds are session-local); keying by `gid` would burden
  // every write site for something with zero persistence value. See transaction-row.test.tsx's
  // "two rows sharing the same rowId … expand independently" guard.
  const [expanded, setExpanded] = useState<'none' | 'split'>('none');

  const splitLines = row.splitLines ?? null;
  const splitSuggestion = row.splitSuggestion ?? null;

  // A row of a finished review, or an imported row, takes nothing at all.
  const frozen = rowIsReadOnly(row.reviewStatus, readOnly);
  // YNAB may already hold this row as the unanswered import sent it, so the row PATCH
  // refuses every edit but its review status. Show its fields as text, not as editors. A frozen
  // row's fields are text too.
  const locked = frozen || (!!row.createOutcomeUnknown && row.reviewStatus !== 'imported');

  // Source row data from props, falling back to the active session so
  // the single-session screen renders identically.
  const categories = categoriesProp ?? activeSession?.categories;
  const existingPayees = existingPayeesProp ?? activeSession?.existingPayees;
  const payeeCategoryMap = payeeCategoryMapProp ?? activeSession?.payeeCategoryMap;
  const provider = providerProp ?? activeSession?.provider ?? '';
  const accountName = accountNameProp ?? activeSession?.ynabAccountName;
  const currentAccountId = currentAccountIdProp ?? activeSession?.ynabAccountId;
  const isTransfer = !!row.transferPayeeId;
  const isSplit = !!splitLines?.length;

  const {
    categoryOpen,
    setCategoryOpen,
    payeeOpen,
    payeeMode,
    handlePayeeOpenChange,
    memoRef,
    rowRef,
    restoreFocus,
  } = useRowEditorRequest({
    editorRequest,
    rowKey: key,
    locked,
    canOpenCategory: !isTransfer && !isSplit && !!categories,
    canEditPayee: !!(existingPayees && payeeCategoryMap),
    canOpenSplitOnEnter: isSplit,
    canOpenSplit: true,
    onOpenSplit: () => setExpanded('split'),
    onConsumed: onEditorRequestConsumed,
  });

  const isApproved = row.reviewStatus === 'approved';
  const isSkipped = row.reviewStatus === 'skipped';

  const amount = formatAmount(toMilliunits(row.provider.amount));
  const details = formatTransactionDetails(row.provider);
  const storeDetailsInMemo = useSessionStore((s) => s.detailsInMemo);
  const detailsInMemo = detailsInMemoProp ?? storeDetailsInMemo;
  const detailsMemo =
    detailsInMemo && !locked && details.detailText
      ? appendMemoDetails(row.memo, details.detailText)
      : null;
  const detailsHint =
    detailsMemo && detailsMemo !== (row.memo ?? null)
      ? { label: 'Details', value: detailsMemo }
      : null;
  const outcomeNote = importOutcomeNote({
    reviewStatus: row.reviewStatus,
    duplicateImportId: row.duplicateImportId,
    createOutcomeUnknown: row.createOutcomeUnknown,
    hasImportId: generateImportId(row.provider, provider) !== undefined,
  });
  const lockedCategoryLabel = isTransfer
    ? 'Transfer'
    : isSplit
      ? `Split · ${splitLines?.length ?? 0} lines`
      : (row.categoryName ?? 'No category');

  return (
    <>
      <tr
        ref={rowRef}
        tabIndex={-1}
        data-row-id={key}
        className={cn(
          'border-b border-border transition-colors focus:outline-none',
          getRowBackground(row),
          // outline (not ring) so the focus indicator composes with the
          // conf-edge inset box-shadow instead of overriding it.
          focused && 'outline outline-2 -outline-offset-2 outline-primary/50',
          isSkipped && 'line-through'
        )}
      >
        {/* Checkbox */}
        <td className="p-2">
          <Checkbox
            checked={selected}
            disabled={frozen}
            onCheckedChange={() => toggleRowSelection(key)}
          />
        </td>

        {/* Confidence meter */}
        <td className="p-2">
          <span
            className={cn('cf-meter', confidenceMeterClass(row.categorySuggestion?.confidence))}
            aria-hidden="true"
          >
            <i className="f1" />
            <i className="f2" />
            <i className="f3" />
          </span>
        </td>

        {/* Provider tile */}
        <td className="p-2">
          <RowAccountTile provider={provider} accountName={accountName} />
        </td>

        {/* Date (MM-DD) */}
        <td className="p-2 font-mono tabular-nums text-sm text-text-secondary" dir="ltr">
          {formatReviewDate(row.provider.date)}
        </td>

        {/* Amount — outflow neutral ink, inflow emerald; sign carries direction */}
        <td className="p-2 text-right" dir="ltr">
          <span
            className={cn(
              'font-mono tabular-nums font-medium text-sm whitespace-nowrap',
              amount.tone === 'in' ? 'text-success' : 'text-text-primary'
            )}
          >
            {amount.text}
          </span>
          {details.originalAmountText && (
            <div
              className="font-mono tabular-nums text-[10px] text-text-muted whitespace-nowrap"
              title="Original currency and amount"
            >
              {details.originalAmountText}
            </div>
          )}
          {details.installmentText && (
            <div
              className="font-mono tabular-nums text-[10px] text-text-muted whitespace-nowrap"
              title="Instalment"
            >
              {details.installmentText}
            </div>
          )}
        </td>

        {/* Payee — dir="auto" + bidi isolation so Hebrew renders RTL in the LTR table */}
        <td className="p-2" style={{ unicodeBidi: 'plaintext' }}>
          {existingPayees && payeeCategoryMap && !locked ? (
            <PayeeAutocomplete
              sessionId={sessionId}
              rowId={row.rowId}
              value={row.payeeName}
              originalValue={row.provider.description}
              existingPayees={existingPayees}
              payeeCategoryMap={payeeCategoryMap}
              amount={row.provider.amount}
              transferAccounts={transferAccounts}
              currentAccountId={currentAccountId}
              suppressCategoryHint={isSplit}
              open={payeeOpen}
              mode={payeeMode}
              onOpenChange={handlePayeeOpenChange}
              onRestoreFocus={restoreFocus}
              onOpen={fetchTransferAccounts}
              onUpdate={(updates) => updateTransaction(sessionId, row.rowId, updates)}
            />
          ) : (
            <span className="text-sm" dir="auto">
              {row.payeeName}
            </span>
          )}
          {agentOwnsPayee(row) && <AgentProposalChip reason={row.agentPayee?.reason} />}
        </td>

        {/* Category + source chip — a transfer/split takes no plain category (locked/editable
            pill instead); CategoryCell owns the whole mode decision. */}
        <td className="p-2">
          <div className="flex flex-col items-start gap-1">
            {locked ? (
              <span className="text-sm" dir="auto">
                {lockedCategoryLabel}
              </span>
            ) : (
              <CategoryCell
                sessionId={sessionId}
                rowId={row.rowId}
                rowKey={key}
                categoryId={row.categoryId}
                categoryName={row.categoryName}
                categorySuggestion={row.categorySuggestion}
                categories={categories}
                amount={row.provider.amount}
                isTransfer={isTransfer}
                splitLines={splitLines}
                splitSuggestion={splitSuggestion}
                splitEditorOpen={expanded === 'split'}
                onOpenSplitEditor={() => setExpanded('split')}
                onRemoveSplit={() =>
                  void updateTransaction(sessionId, row.rowId, { ...CLEAR_SPLIT })
                }
                categoryPickerOpen={categoryOpen}
                onCategoryPickerOpenChange={setCategoryOpen}
                onRestoreFocus={restoreFocus}
                // CategoryCell calls this only for a picked category: once it is saved, spread it
                // to the other rows of the same expense (`@sync/category-propagation`). Not after
                // a refused save: the row is back on its old category, which must not spread.
                onUpdate={(updates) => {
                  const snapshot = {
                    payeeName: row.payeeName,
                    resolvedPayeeName: row.resolvedPayeeName,
                    payeeAutoResolved: row.payeeAutoResolved,
                    categoryId: row.categoryId,
                    categorySuggestion: row.categorySuggestion,
                    provider: row.provider,
                  };
                  const hasSplitSuggestion = splitSuggestion !== null;
                  void updateTransaction(sessionId, row.rowId, updates).then((saved) => {
                    if (!saved) return;
                    onCategoryPicked?.(sessionId, row.rowId);
                    offerCategoryRuleForRow({ row: snapshot, updates, hasSplitSuggestion });
                  });
                }}
                fallback={<span className="text-sm text-text-muted italic">No category</span>}
              />
            )}
            {/* A decided split IS the categorization, so the source chip is suppressed for it
                exactly as it is for a transfer — otherwise an approved, balanced split row
                still reads "Needs category". A row carrying only a split SUGGESTION keeps the
                chip: nothing has been decided there yet. */}
            {!isTransfer && !isSplit && !locked && (
              <StatusBadge {...categoryChip(row.categoryId, row.categorySuggestion)} />
            )}
            {/* Why the import left this row where it is. The inline-block keeps a skipped row's
                line-through off the explanation. */}
            {outcomeNote && (
              <p className="max-w-64 text-xs text-warning" dir="auto">
                <span className="inline-block">{outcomeNote}</span>
              </p>
            )}
          </div>
        </td>

        {/* Memo */}
        <td className="p-2">
          {locked ? (
            <span className="text-xs" dir="auto">
              {row.memo}
            </span>
          ) : (
            <MemoInput
              memo={row.memo}
              inputRef={memoRef}
              onExitFocus={restoreFocus}
              onCommit={(memo) => void updateTransaction(sessionId, row.rowId, { memo })}
              hint={detailsHint}
            />
          )}
          {agentOwnsMemo(row) && <AgentProposalChip reason={row.agentMemo?.reason} />}
        </td>

        {/* Actions — Approve (green when active, gated on rowIsApprovable) / Skip; a frozen row
            says what became of it instead. */}
        <td className="p-2">
          {frozen ? (
            <span className="block text-center text-xs text-text-muted">
              {readOnlyRowLabel(row.reviewStatus)}
            </span>
          ) : (
            <div className="flex items-center justify-center gap-1">
              <Button
                size="icon-sm"
                variant={isApproved ? 'default' : 'outline'}
                className={cn(
                  isApproved && 'bg-success border-success text-white hover:bg-success/90'
                )}
                disabled={!rowIsApprovable(row, { categories }) && !isApproved}
                aria-label={isApproved ? 'Unapprove' : 'Approve'}
                title={isApproved ? 'Unapprove' : 'Approve'}
                onClick={() => onToggleApprove?.(key)}
                onKeyDown={stopRowKeys}
              >
                <Check />
              </Button>
              <Button
                size="icon-sm"
                variant={isSkipped ? 'secondary' : 'ghost'}
                aria-label={isSkipped ? 'Un-ignore' : 'Ignore'}
                title={isSkipped ? 'Un-ignore' : 'Ignore — never offer this row again'}
                onClick={() => onToggleSkip?.(key)}
                onKeyDown={stopRowKeys}
              >
                <X />
              </Button>
            </div>
          )}
        </td>
      </tr>

      {expanded === 'split' && (
        <SplitEditorRow
          totalMilli={expectedTotalMilliunits(row)}
          initialLines={splitLines ?? splitSuggestion?.lines ?? []}
          categories={categories ?? []}
          payeeName={row.payeeName}
          onCancel={() => {
            setExpanded('none');
            restoreFocus();
          }}
          onSave={(lines) => {
            void updateTransaction(sessionId, row.rowId, {
              splitLines: lines,
              ...CLEAR_CATEGORY,
              ...CLEAR_TRANSFER,
            });
            setExpanded('none');
            restoreFocus();
          }}
        />
      )}
    </>
  );
}
