'use client';

import { Tags } from 'lucide-react';
import { toast } from 'sonner';
import { CategoryPicker } from '@/components/pickers/category-picker';
import { offerCategoryRules } from '@/hooks/use-category-rule-offer';
import type { BulkCategoryOutcome } from '@/stores/session-store';
import type { SyncSessionCategory } from '@sync/types';

interface BulkCategoryButtonProps {
  /** The categories to offer: the snapshot of the first selected row's session (the sessions
   *  in one review share a budget; each row is re-resolved against its own on write). */
  categories: SyncSessionCategory[] | undefined;
  /** Negative when any selected row is an outflow: income-only categories are then greyed out,
   *  as the row picker does for an outflow row. The store skips any row a category can't take. */
  amount: number;
  /** Runs the store's bulk set over the selection. */
  onPick: (categoryId: string, categoryName: string) => Promise<BulkCategoryOutcome>;
}

/** The toast line for what a bulk set did. Exported for its test. */
export function bulkCategorySummary(outcome: BulkCategoryOutcome): {
  title: string;
  description: string | undefined;
} {
  const n = outcome.applied.length;
  const title =
    n === 0
      ? `No selected transaction can take ${outcome.categoryName}`
      : `Set ${outcome.categoryName} on ${n} transaction${n === 1 ? '' : 's'}`;
  const description =
    outcome.skipped > 0
      ? `${outcome.skipped} skipped: a transfer, a split, a row already approved or ignored, or a category not allowed for the amount`
      : undefined;
  return { title, description };
}

/**
 * The bulk bar's "Set category": opens the row category picker, then sets the picked category
 * on every selected row that can take it. Rows stay pending and selected, so Approve Selected
 * is the next click. A toast says how many were set and skipped, with Undo.
 */
export function BulkCategoryButton({ categories, amount, onPick }: BulkCategoryButtonProps) {
  if (!categories) return null;

  const handlePick = ({
    categoryId,
    categoryName,
  }: {
    categoryId: string;
    categoryName: string;
  }) => {
    void onPick(categoryId, categoryName).then((outcome) => {
      const { title, description } = bulkCategorySummary(outcome);
      if (outcome.applied.length === 0) {
        toast.warning(title, description ? { description } : undefined);
        return;
      }
      toast.success(title, {
        ...(description ? { description } : {}),
        action: { label: 'Undo', onClick: outcome.undo },
      });
      if (outcome.offers?.length) {
        offerCategoryRules(outcome.offers);
      }
    });
  };

  return (
    <CategoryPicker
      sessionId="bulk"
      rowId="bulk"
      value={null}
      valueName={null}
      categories={categories}
      amount={amount}
      onUpdate={handlePick}
      trigger={
        <button
          type="button"
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium border border-primary/40 text-[color:var(--brand-ink)] hover:bg-primary/10 transition-colors"
        >
          <Tags className="h-3.5 w-3.5" />
          Set category
        </button>
      }
    />
  );
}
