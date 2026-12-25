'use client';

import { useState } from 'react';
import { RefreshCw, Check, X } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { cn, stopRowKeys } from '@/lib/utils';
import { AgentProposalChip, StatusBadge } from './status-badge';
import { agentOwnsMemo, agentOwnsPayee } from '@sync/agent-proposal';
import { CategoryCell } from './category-cell';
import { ExistingSplitPanel } from './existing-split-panel';
import { MemoInput } from './memo-input';
import { PayeeAutocomplete } from '@/components/pickers/payee-autocomplete';
import { SplitEditorRow } from './split-editor-row';
import { useSessionStore } from '@/stores/session-store';
import { offerCategoryRuleForRow } from '@/hooks/use-category-rule-offer';
import { useRowEditorRequest, type RowEditorRequest } from '@/hooks/use-row-editor-request';
import { RowAccountTile } from './row-account-tile';
import {
  expectedTotalMilliunits,
  rowIsApprovable,
  toMilliunits,
  writesBankTruth,
} from '@sync/matcher';
import {
  CLEAR_CATEGORY,
  CLEAR_SPLIT,
  CLEAR_TRANSFER,
  isSplitTransaction,
  PENDING_SPLIT_CONVERSION_SUPPORTED,
} from '@sync/splits';
import { formatAmount, formatTransactionDetails } from '@sync/money-format';
import {
  formatReviewDate,
  confidenceMeterClass,
  categoryChip,
  pendingCorrection,
  pendingMemoHint,
  readOnlyRowLabel,
  rowIsReadOnly,
} from '@sync/review-table-view';
import type {
  SyncSessionPendingUpdate,
  SyncSessionCategory,
  PayeeCategoryMapping,
} from '@sync/types';

interface PendingUpdateRowProps {
  row: SyncSessionPendingUpdate;
  focused: boolean;
  sessionId: string;
  /**
   * Globally-unique row key for the multi-account path (`${sessionId}::${rowId}`).
   * Omitted on the single-session screen → falls back to `row.rowId`. Selection,
   * focus, the `data-row-id` DOM hook, and the picker/approve/skip callbacks all
   * key off it; rowIds are only session-local.
   */
  gid?: string | undefined;
  /** Bank provider id for the row's monogram tile (falls back to the session). */
  provider?: string | undefined;
  /** The row's YNAB account name, shown on hovering the monogram tile (falls back to the session). */
  accountName?: string | undefined;
  /**
   * Row data sources (mirror TransactionRow). Omitted on the single-session path
   * → fall back to `activeSession`; the multi-account table passes them per row so
   * pending rows are editable (category/payee) just like new-transaction rows.
   */
  categories?: SyncSessionCategory[] | undefined;
  existingPayees?: string[] | undefined;
  payeeCategoryMap?: PayeeCategoryMapping[] | undefined;
  /** This row's own YNAB account id — excluded from the transfer picker (no self-transfer).
   *  Omitted on the single-session path → falls back to `activeSession.ynabAccountId`. */
  currentAccountId?: string | undefined;
  editorRequest?: RowEditorRequest | null | undefined;
  onEditorRequestConsumed?: (() => void) | undefined;
  /** Whether converting this EXISTING pending transaction into a split via the update API is
   *  allowed. Defaults to the module constant `PENDING_SPLIT_CONVERSION_SUPPORTED` — taken as a
   *  prop (rather than read directly inside the component) for the same reason
   *  `toYnabUpdateTransactions`'s `allowSplitConversion` option is: both the allowed and
   *  disallowed UI are unit-testable without mocking a module. */
  allowSplitConversion?: boolean | undefined;
  onToggleApprove?: ((rowId: string) => void) | undefined;
  onToggleSkip?: ((rowId: string) => void) | undefined;
  /** A category was picked on this row and saved: the screen spreads it to the other rows of
   *  the same expense (`useCategoryPropagation`). Addressed by session + bare rowId. */
  onCategoryPicked?: ((sessionId: string, rowId: string) => void) | undefined;
  /** As on `TransactionRow`: the review is finished, so nothing on the row can change
   * . An imported row is read-only without it. */
  readOnly?: boolean | undefined;
}

export function PendingUpdateRow({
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
  allowSplitConversion,
  onToggleApprove,
  onToggleSkip,
  onCategoryPicked,
  readOnly = false,
}: PendingUpdateRowProps) {
  // Widened from a plain boolean so only ONE sub-row (the "Updating existing…" detail row, or
  // the split editor) is ever open at a time — both are conditioned on this SAME variable, so
  // they are mutually exclusive by construction, not by extra bookkeeping.
  const [expanded, setExpanded] = useState<'none' | 'detail' | 'split'>('none');

  // Globally-unique key for selection / focus / DOM hooks / picker callbacks;
  // bare rowId on the single-session path. The memo edit keeps the bare rowId +
  // sessionId — the store routes it by sessionId. A plain expression (not a
  // hook), computed before the hook calls below so it can feed the selector.
  const key = gid ?? row.rowId;

  const updateTransaction = useSessionStore((s) => s.updateTransaction);
  const toggleRowSelection = useSessionStore((s) => s.toggleRowSelection);
  // A boolean, so a toggle elsewhere in the table does not re-render this row.
  const selected = useSessionStore((s) => s.selectedRows.has(key));
  const activeSession = useSessionStore((s) => s.activeSession);
  const transferAccounts = useSessionStore((s) => s.transferAccounts) ?? [];
  const fetchTransferAccounts = useSessionStore((s) => s.fetchTransferAccounts);

  const isApproved = row.reviewStatus === 'approved';
  const isSkipped = row.reviewStatus === 'skipped';
  // A row of a finished review, or an imported row, takes nothing at all, so its
  // fields are text and it offers no Approve, Ignore or selection.
  const frozen = rowIsReadOnly(row.reviewStatus, readOnly);

  const provider = providerProp ?? activeSession?.provider ?? '';
  const accountName = accountNameProp ?? activeSession?.ynabAccountName;
  const categories = categoriesProp ?? activeSession?.categories;
  const existingPayees = existingPayeesProp ?? activeSession?.existingPayees;
  const payeeCategoryMap = payeeCategoryMapProp ?? activeSession?.payeeCategoryMap;
  const currentAccountId = currentAccountIdProp ?? activeSession?.ynabAccountId;
  const isTransfer = !!row.transferPayeeId;
  const amount = formatAmount(toMilliunits(row.provider.amount));
  const details = formatTransactionDetails(row.provider);
  const existing = formatAmount(row.ynabTransaction.amount);
  const descDiffers = row.provider.description !== row.payeeName;

  const existingSplitLines = row.ynabTransaction.subtransactions ?? [];
  const isReadonlySplit = isSplitTransaction(row.ynabTransaction);

  // A split DECISION (or a pre-fill hint) on a pending row is only ever offered while
  // conversion is supported — see `PENDING_SPLIT_CONVERSION_SUPPORTED`'s doc in splits.ts.
  // When it isn't, this row behaves as if it never had one, for every purpose below
  // (`CategoryCell`, the keyboard seam, and the editor sub-row).
  const offerSplitEditor = allowSplitConversion ?? PENDING_SPLIT_CONVERSION_SUPPORTED;
  const splitLines = offerSplitEditor ? (row.splitLines ?? null) : null;
  const splitSuggestion = offerSplitEditor ? (row.splitSuggestion ?? null) : null;
  const isSplit = isReadonlySplit || !!splitLines?.length;

  // What the import will correct on the YNAB row — decided by the same `writesBankTruth` the
  // update builders use — and the memo the row does not carry.
  const correction = pendingCorrection({
    bankDate: row.provider.date,
    bankAmountMilli: toMilliunits(row.provider.amount),
    ynabDate: row.ynabTransaction.date,
    ynabAmountMilli: row.ynabTransaction.amount,
    writesBankTruth: writesBankTruth(row.ynabTransaction, {
      categoryLocked: !!row.categoryLocked,
      splitConversion: !!splitLines?.length,
    }),
  });
  const memoHint = pendingMemoHint({
    memo: row.memo,
    bankMemo: row.bankMemo,
    ynabMemo: row.ynabTransaction.memo,
  });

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
    locked: frozen,
    canOpenCategory: !isTransfer && !isSplit && !!categories,
    canEditPayee: !!(existingPayees && payeeCategoryMap),
    canOpenSplitOnEnter: !!splitLines?.length,
    canOpenSplit: !isReadonlySplit && offerSplitEditor,
    onOpenSplit: () => setExpanded('split'),
    onConsumed: onEditorRequestConsumed,
  });

  return (
    <>
      <tr
        ref={rowRef}
        tabIndex={-1}
        data-row-id={key}
        className={cn(
          'border-b border-border transition-colors row-pending-update focus:outline-none',
          focused && 'outline outline-2 -outline-offset-2 outline-primary/50',
          isSkipped && 'opacity-60 line-through'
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
          {correction.dateWas && (
            <div className="text-[10px] text-text-muted" title="YNAB date, corrected on import">
              was {formatReviewDate(correction.dateWas)}
            </div>
          )}
        </td>

        {/* Amount */}
        <td className="p-2 text-right" dir="ltr">
          <span
            className={cn(
              'font-mono tabular-nums font-medium text-sm whitespace-nowrap',
              amount.tone === 'in' ? 'text-success' : 'text-text-primary'
            )}
          >
            {amount.text}
          </span>
          {correction.amountDiffers && (
            <div
              className="font-mono tabular-nums text-[10px] text-text-muted whitespace-nowrap"
              title="YNAB amount, corrected on import"
            >
              was {existing.text}
            </div>
          )}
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

        {/* Payee — editable autocomplete (static label as a fallback without payee data) */}
        <td className="p-2" style={{ unicodeBidi: 'plaintext' }}>
          {existingPayees && payeeCategoryMap && !frozen ? (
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
            <>
              <span className="text-sm" dir="auto">
                {row.payeeName}
              </span>
              {descDiffers && (
                <div
                  className="text-xs text-text-muted mt-0.5 truncate"
                  dir="auto"
                  title={row.provider.description}
                >
                  &larr; {row.provider.description}
                </div>
              )}
            </>
          )}
          {agentOwnsPayee(row) && <AgentProposalChip reason={row.agentPayee?.reason} />}
        </td>

        {/* Category — CategoryCell owns the whole mode decision + source chip + the
            "matches existing" detail toggle */}
        <td className="p-2">
          <div className="flex flex-col items-start gap-1">
            {frozen ? (
              <span className="text-sm break-words" dir="auto">
                {isTransfer
                  ? 'Transfer'
                  : isSplit
                    ? `Split · ${(splitLines ?? existingSplitLines).length} lines`
                    : (row.categoryName ?? 'No category')}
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
                existingSplitLines={existingSplitLines}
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
                fallback={
                  <span className="text-sm break-words" dir="auto">
                    {row.categoryName ?? (
                      <span className="text-text-muted italic">No category</span>
                    )}
                  </span>
                }
              />
            )}
            <div className="flex items-center gap-1.5">
              {/* Suppressed for a decided split for the same reason as a transfer — the split
                  IS the categorization. A split SUGGESTION alone keeps the chip. */}
              {!isTransfer && !isSplit && !frozen && (
                <StatusBadge {...categoryChip(row.categoryId, row.categorySuggestion)} />
              )}
              <button
                className="inline-flex items-center gap-0.5 text-[10px] text-text-muted hover:text-text-secondary"
                onClick={() => setExpanded((prev) => (prev === 'detail' ? 'none' : 'detail'))}
                title="Matches an existing transaction"
              >
                <RefreshCw className="h-3 w-3" />
                update
              </button>
            </div>
          </div>
        </td>

        {/* Memo */}
        <td className="p-2">
          {frozen ? (
            <span className="text-xs" dir="auto">
              {row.memo}
            </span>
          ) : (
            <MemoInput
              memo={row.memo}
              hint={memoHint}
              inputRef={memoRef}
              onExitFocus={restoreFocus}
              onCommit={(memo) => void updateTransaction(sessionId, row.rowId, { memo })}
            />
          )}
          {agentOwnsMemo(row) && <AgentProposalChip reason={row.agentMemo?.reason} />}
        </td>

        {/* Actions — Approve (gated on rowIsApprovable, exactly as the page handlers are) / Skip;
            a frozen row says what became of it instead. */}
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

      {/* Expanded sub-row — "matches an existing transaction" detail (+ the existing split's
          own lines, when this pending row's YNAB transaction is itself a split). */}
      {expanded === 'detail' && (
        <tr className="border-b border-border bg-surface-raised">
          <td colSpan={9} className="px-6 py-2">
            <p className="text-xs text-text-muted">
              Updating existing: &ldquo;{row.ynabTransaction.payee_name}&rdquo; on{' '}
              {row.ynabTransaction.date} for{' '}
              <span dir="ltr" className="font-mono">
                {existing.text}
              </span>
              {row.ynabTransaction.category_name && (
                <> &mdash; {row.ynabTransaction.category_name}</>
              )}
            </p>
            {isReadonlySplit && (
              <ExistingSplitPanel
                subtransactions={existingSplitLines}
                ynabAmountMilli={row.ynabTransaction.amount}
                bankAmount={row.provider.amount}
              />
            )}
          </td>
        </tr>
      )}

      {/* Expanded sub-row — the split editor, only ever reachable while
          `PENDING_SPLIT_CONVERSION_SUPPORTED` (or the injected override) allows it. */}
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
