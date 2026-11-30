'use client';

import type { Ref } from 'react';
import { X } from 'lucide-react';
import { CategoryPicker } from '@/components/pickers/category-picker';
import { AmountInput } from './amount-input';
import type { SplitLine, SyncSessionCategory } from '@sync/types';

export interface SplitLineRowProps {
  line: SplitLine;
  /** Position within the line list — drives the 1-based labels ("Amount for line N",
   *  "Remove line N") and has nothing to do with `line.lineId`, which is never renumbered. */
  index: number;
  /** Sign of the parent transaction's total (`totalMilli < 0 ? -1 : 1`). Bridges this line's
   *  TRUE (YNAB-ready) signed `amount` to the magnitude shown in the box — see the module doc. */
  parentSign: 1 | -1;
  categories: SyncSessionCategory[];
  /** Called with the TRUE (parent-signed) milliunits — never the box's raw display value. */
  onAmountChange: (lineId: string, trueMilli: number | null) => void;
  onCategoryChange: (lineId: string, categoryId: string, categoryName: string) => void;
  onRemove: (lineId: string) => void;
  /** Attached to this line's amount `<input>` — used by `SplitEditorRow` to focus a freshly
   *  added line without reaching into the DOM by class/id. */
  amountInputRef?: Ref<HTMLInputElement> | undefined;
}

/**
 * One editable line of a split: a `CategoryPicker` + an `AmountInput` + a remove button, laid
 * out as CSS grid `div`s — deliberately NOT a nested `<table>`, which would inherit the
 * `conf-edge` descendant selectors in `globals.css` and draw stray confidence bars.
 *
 * Sign convention (see `SplitEditorRow`'s doc for the full rationale): the box displays a
 * MAGNITUDE for a line matching the parent's direction, and an explicit sign for one that
 * doesn't. Converting between that display value and the line's TRUE stored `amount` is exactly
 * `display = true * parentSign` — and, since `parentSign` is ±1, the identical formula also
 * converts an entered display value back to a true amount, so the same one-liner is used both
 * ways.
 */
export function SplitLineRow({
  line,
  index,
  parentSign,
  categories,
  onAmountChange,
  onCategoryChange,
  onRemove,
  amountInputRef,
}: SplitLineRowProps) {
  const displayMilli = line.amount * parentSign;

  return (
    <div className="grid grid-cols-[1fr_112px_28px] items-center gap-2">
      <div style={{ unicodeBidi: 'plaintext' }} className="min-w-0">
        <CategoryPicker
          sessionId="split-editor"
          rowId={line.lineId}
          value={line.categoryId}
          valueName={line.categoryName}
          categories={categories}
          // CategoryPicker's income-only gate only reads the SIGN of `amount` (see
          // `categoryAllowedForAmount`), and the actual policy (`disallowedSplitLineName`)
          // forbids a category when EITHER the line's own sign OR the parent's sign forbids it
          // — a positive line inside an otherwise-outflow split is still part of an expense.
          // Passing just `line.amount` would let the picker enable Ready to Assign on such a
          // line even though the server-side check (and `isCompleteSplit`) would still refuse
          // it, so the sign passed here is negative whenever EITHER sign is negative.
          amount={line.amount < 0 || parentSign < 0 ? -1 : 1}
          onUpdate={({ categoryId, categoryName }) =>
            onCategoryChange(line.lineId, categoryId, categoryName)
          }
        />
      </div>

      <AmountInput
        ref={amountInputRef}
        label={`Amount for line ${index + 1}`}
        value={displayMilli}
        onChange={(entered) =>
          onAmountChange(line.lineId, entered === null ? null : entered * parentSign)
        }
      />

      <button
        type="button"
        aria-label={`Remove line ${index + 1}`}
        onClick={() => onRemove(line.lineId)}
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-text-muted hover:bg-error/10 hover:text-error"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
