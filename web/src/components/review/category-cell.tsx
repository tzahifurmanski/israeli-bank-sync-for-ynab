'use client';

import { useMemo, type ReactNode } from 'react';
import { CategoryPicker } from '@/components/pickers/category-picker';
import { TransferCategoryPill } from './transfer-category-pill';
import { SplitSummaryPill } from './split-summary-pill';
import { assignableCategoryIds } from '@sync/matcher';
import { isUnassignableCategory, CLEAR_SPLIT, CLEAR_TRANSFER } from '@sync/splits';
import type {
  CategorySuggestion,
  RowUpdate,
  SplitLine,
  SplitSuggestion,
  SyncSessionCategory,
  YnabSubTransaction,
} from '@sync/types';

export interface CategoryCellProps {
  sessionId: string;
  rowId: string;
  /** Unique id-base for this row's aria/element ids — `gid ?? rowId` (never re-derived here). */
  rowKey: string;
  categoryId: string | null;
  categoryName: string | null;
  categorySuggestion: CategorySuggestion | null;
  /** Omitted → no categories snapshot is available yet; `fallback` is rendered instead of a
   *  picker (mirrors the pre-existing per-row `categories ? <CategoryPicker/> : <span/>`). */
  categories?: SyncSessionCategory[] | undefined;
  /** The row's amount (negative = outflow) — threaded straight through to `CategoryPicker`,
   *  which gates income-only categories (e.g. `Inflow: Ready to Assign`) off an outflow row. */
  amount: number;
  isTransfer: boolean;
  /** The user's OWN split decision (new row, or a pending row while conversion is supported —
   *  the caller is responsible for withholding this when it isn't, see
   *  `PENDING_SPLIT_CONVERSION_SUPPORTED`). */
  splitLines?: SplitLine[] | null | undefined;
  /** A pre-fill hint — never importable on its own. Same withholding caveat as `splitLines`. */
  splitSuggestion?: SplitSuggestion | null | undefined;
  /** The EXISTING YNAB split's own sub-lines (pending rows only). Non-empty makes this cell
   *  fully read-only — no `CategoryPicker` path exists once this is set, by design (this is
   *  the fix for the "Split" pseudo-category clobber bug). */
  existingSplitLines?: readonly YnabSubTransaction[] | undefined;
  /** Whether THIS row's split editor sub-row is currently open (drives the editable pill's
   *  `aria-expanded`). Meaningless (ignored) unless `splitLines` is set. */
  splitEditorOpen: boolean;
  /** Open the split editor, pre-filled from `splitLines ?? splitSuggestion?.lines ?? []` — the
   *  caller (the row component) owns that seeding + the local open/close state. */
  onOpenSplitEditor: () => void;
  /** Drop the row's split decision back to a plain category (`{ ...CLEAR_SPLIT }`). Only wired
   *  up next to the editable pill — nothing to remove for a suggestion-only row. */
  onRemoveSplit: () => void;
  onUpdate: (updates: RowUpdate) => void;
  categoryPickerOpen?: boolean | undefined;
  onCategoryPickerOpenChange?: ((open: boolean) => void) | undefined;
  onRestoreFocus?: (() => void) | undefined;
  /** Rendered when `categories` is absent and the row is neither a transfer nor a split. The
   *  two row components differ here (TransactionRow: a bare "No category"; PendingUpdateRow:
   *  the existing YNAB category name), so the leaf is supplied by the caller rather than
   *  hardcoded here. */
  fallback: ReactNode;
}

/**
 * The single mode switch for a review row's category cell. Owns the decision between:
 * a locked read-only pill for an EXISTING YNAB split, a locked pill for a transfer, an editable
 * pill for a user-authored split, a plain picker (with an optional "Set up split" chip) when a
 * split SUGGESTION exists, or the plain picker as it always worked. `TransactionRow` and
 * `PendingUpdateRow` each render only this component in place of their old 3-way ternary.
 *
 * Render precedence (first match wins) — see the module's call sites for why each check is
 * cheap and order-sensitive:
 * 1. `existingSplitLines?.length` — read-only, no `CategoryPicker` at all.
 * 2. `isTransfer` — locked "Transfer · N/A".
 * 3. `splitLines?.length` — editable "✨ Split · N lines" pill.
 * 4. `splitSuggestion` — plain picker (showing "Select category…") + a "Set up split" chip.
 * 5. otherwise — the plain picker, exactly as before this component existed.
 */
export function CategoryCell({
  sessionId,
  rowId,
  rowKey,
  categoryId,
  categoryName,
  categorySuggestion,
  categories,
  amount,
  isTransfer,
  splitLines,
  splitSuggestion,
  existingSplitLines,
  splitEditorOpen,
  onOpenSplitEditor,
  onRemoveSplit,
  onUpdate,
  categoryPickerOpen,
  onCategoryPickerOpenChange,
  onRestoreFocus,
  fallback,
}: CategoryCellProps) {
  const assignableIds = useMemo(() => assignableCategoryIds(categories ?? []), [categories]);

  function handlePickCategory(updates: { categoryId: string; categoryName: string }) {
    // Picking a real category is a mode switch too: it must clear any split/transfer state
    // the row was carrying, even if neither was actually set (a harmless no-op patch then).
    onUpdate({ ...updates, ...CLEAR_TRANSFER, ...CLEAR_SPLIT });
  }

  if (existingSplitLines && existingSplitLines.length > 0) {
    return (
      <SplitSummaryPill
        variant="readonly"
        lineCount={existingSplitLines.length}
        hintId={`split-readonly-${rowKey}`}
      />
    );
  }

  if (isTransfer) {
    return <TransferCategoryPill hintId={`xfer-${rowKey}`} />;
  }

  if (splitLines && splitLines.length > 0) {
    return (
      <div className="flex items-center gap-1.5">
        <SplitSummaryPill
          variant="editable"
          lineCount={splitLines.length}
          open={splitEditorOpen}
          editorId={`split-editor-${rowKey}`}
          onClick={onOpenSplitEditor}
        />
        <button
          type="button"
          onClick={onRemoveSplit}
          className="text-xs text-text-muted hover:text-error"
        >
          Remove
        </button>
      </div>
    );
  }

  if (!categories) {
    return <>{fallback}</>;
  }

  // A suggestion whose categoryId the budget can no longer accept (in practice, YNAB's "Split"
  // pseudo-category, learned from a legacy session's history) must never be offered as a
  // one-click item — that is exactly the clobber bug this ticket exists to close.
  const safeSuggestion = isUnassignableCategory(categorySuggestion?.categoryId, assignableIds)
    ? null
    : categorySuggestion;

  return (
    <div className="flex items-center gap-1.5">
      <CategoryPicker
        sessionId={sessionId}
        rowId={rowId}
        value={categoryId}
        valueName={categoryName}
        categories={categories}
        amount={amount}
        suggestion={safeSuggestion}
        open={categoryPickerOpen}
        onOpenChange={onCategoryPickerOpenChange}
        onRestoreFocus={onRestoreFocus}
        onUpdate={handlePickCategory}
      />
      {splitSuggestion && (
        <button
          type="button"
          onClick={onOpenSplitEditor}
          className="inline-flex items-center rounded-md bg-primary/10 px-1.5 py-0.5 text-xs text-[color:var(--brand-ink)] hover:bg-primary/20"
        >
          Set up split
        </button>
      )}
    </div>
  );
}
