'use client';

import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { formatShekels } from '@sync/money-format';
import {
  applyRemainderTo,
  newSplitLine,
  splitRemainder,
  validateSplitLines,
  type SplitProblem,
} from '@sync/splits';
import type { SplitLine, SyncSessionCategory } from '@sync/types';
import { SplitLineRow } from './split-line-row';

export interface SplitEditorRowProps {
  /** Signed milliunits — the parent transaction's total that every line must sum to. */
  totalMilli: number;
  initialLines: SplitLine[];
  categories: SyncSessionCategory[];
  /** Aria labelling only — NOT used as a DOM identity key (see `data-split-editor-for`). */
  payeeName: string;
  colSpan?: number;
  onCancel: () => void;
  onSave: (lines: SplitLine[]) => void;
}

/** Row-navigation keys the app's `useKeyboardNav` window listener acts on. Stopped here so
 *  interacting with the editor's own controls never also approves/skips/moves focus on the row
 *  underneath — see the module doc below. */
const ROW_NAV_KEYS = new Set([
  ' ',
  'Enter',
  'x',
  'j',
  'k',
  'e',
  'm',
  't',
  's',
  '?',
  'ArrowUp',
  'ArrowDown',
]);

function focusEditor(container: HTMLDivElement | null) {
  container?.focus();
}

/** Sign of the parent total; treats a (degenerate) zero total as positive. */
function parentSignOf(totalMilli: number): 1 | -1 {
  return totalMilli < 0 ? -1 : 1;
}

const PROBLEM_MESSAGE: Record<SplitProblem['kind'], string> = {
  malformed_amount: 'Every line needs a valid amount',
  no_lines: 'A split needs at least 2 lines',
  too_few_lines: 'A split needs at least 2 lines',
  unbalanced: 'Remaining must be 0.00',
  zero_amount: 'Every line needs a non-zero amount',
  missing_category: 'Every line needs a category',
  duplicate_line_id: 'Something went wrong with these split lines — remove and re-add one',
  // Unreachable today (pure layer only): this editor's `validateSplitLines` call below
  // doesn't pass a category snapshot yet, so this kind can never actually be produced here.
  // Present only so `SplitProblem['kind']`'s widened union stays exhaustive at the type level;
  // wiring the snapshot through (so this becomes reachable) is a separate PR.
  disallowed_category: "One of these lines uses a category that isn't allowed here",
};

/**
 * Inline "split this transaction across N categories" editor. Mirrors the `pending-update-row`
 * expandable-`<tr>` precedent (a `<tr><td colSpan>` sub-row, not a dialog).
 *
 * STORE-FREE / ROW-TYPE-FREE by design: takes `totalMilli` + `initialLines` in, hands
 * `SplitLine[]` back via `onSave` — no `SyncSessionCandidate`/`SyncSessionPendingUpdate`, no
 * Zustand. The integrating parent owns session/row plumbing; this component owns only the split
 * math (via `@sync/splits`, never reimplemented) and its own draft state.
 *
 * Sign convention: the editor works in MAGNITUDES — for an outflow (₪412.36, `totalMilli` < 0)
 * the user types `300`, not `-300`. Internally, every line's `amount` is kept in TRUE (YNAB-
 * ready) signed milliunits at all times (so `validateSplitLines`/`splitRemainder` can be called
 * directly against `totalMilli`); `SplitLineRow` is the layer that converts between that true
 * value and the magnitude shown in the box, via `display = true * parentSign` (self-inverse,
 * since `parentSign` is ±1). A BARE typed magnitude therefore lands with the parent's sign
 * applied — but an EXPLICITLY typed sign is honored exactly as entered (typing `-50` on an
 * outflow split yields a true `+50000`, a credit/refund line, not `-50000` — i.e. the parent
 * sign is applied exactly ONCE, uniformly, never skipped and never re-applied on top of itself).
 * YNAB allows opposite-sign lines; only the SUM is constrained.
 */
export function SplitEditorRow({
  totalMilli,
  initialLines,
  categories,
  payeeName,
  colSpan = 9,
  onCancel,
  onSave,
}: SplitEditorRowProps) {
  // Seeded ONCE from `initialLines`. Everything else below (`remainder`, `validation`,
  // `balanceState`) is DERIVED from `lines` during render — never separately-tracked state kept
  // in sync via an effect.
  const [lines, setLines] = useState<SplitLine[]>(initialLines);
  // Bumped only when `applyRemainderTo` programmatically overwrites the LAST line's amount (the
  // one case where a line's true amount changes without going through its own `AmountInput`'s
  // `onChange`) — forces just that line to remount so it re-seeds its internal text buffer from
  // the new value. Typing never touches this, so it never disturbs an in-progress edit elsewhere.
  const [revisions, setRevisions] = useState<Record<string, number>>({});
  const pendingFocusLineId = useRef<string | null>(null);

  const headingId = useId();
  const statusId = useId();

  const parentSign = parentSignOf(totalMilli);
  const remainder = splitRemainder(lines, totalMilli);
  const validation = validateSplitLines(lines, totalMilli);

  const balanceState: 'balanced' | 'remaining' | 'over' =
    remainder === 0 ? 'balanced' : remainder * parentSign > 0 ? 'remaining' : 'over';

  const firstProblem = validation.problems[0];
  const blockingMessage = firstProblem ? PROBLEM_MESSAGE[firstProblem.kind] : '';

  function handleAmountChange(lineId: string, trueMilli: number | null) {
    setLines((prev) =>
      prev.map((l) => (l.lineId === lineId ? { ...l, amount: trueMilli ?? 0 } : l))
    );
  }

  function handleCategoryChange(lineId: string, categoryId: string, categoryName: string) {
    setLines((prev) =>
      prev.map((l) => (l.lineId === lineId ? { ...l, categoryId, categoryName } : l))
    );
  }

  function handleRemove(lineId: string) {
    setLines((prev) => prev.filter((l) => l.lineId !== lineId));
  }

  function handleAddLine() {
    const newLine = newSplitLine(lines, splitRemainder(lines, totalMilli));
    pendingFocusLineId.current = newLine.lineId;
    setLines((prev) => [...prev, newLine]);
  }

  function handleAssignRemainder() {
    const last = lines[lines.length - 1];
    if (!last) return;
    const updated = applyRemainderTo(lines, last.lineId, totalMilli);
    if (updated === lines) return;
    setLines(updated);
    setRevisions((prev) => ({ ...prev, [last.lineId]: (prev[last.lineId] ?? 0) + 1 }));
  }

  function handleSave() {
    if (!validation.ok) return;
    onSave(lines);
  }

  function handleContainerKeyDown(e: KeyboardEvent<HTMLElement>) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onCancel();
      return;
    }
    if (ROW_NAV_KEYS.has(e.key)) {
      e.stopPropagation();
    }
  }

  return (
    <tr data-split-editor-for={payeeName}>
      <td
        colSpan={colSpan}
        className="bg-surface-raised px-6 py-4"
        onKeyDown={handleContainerKeyDown}
      >
        <div
          ref={focusEditor}
          tabIndex={-1}
          role="group"
          aria-labelledby={headingId}
          className="flex flex-col gap-3"
        >
          <h4 id={headingId} className="text-sm font-medium text-text-primary">
            Split {formatShekels(totalMilli)} across categories
          </h4>

          <div className="flex flex-col gap-2">
            {lines.map((line, i) => {
              const isPendingFocus = pendingFocusLineId.current === line.lineId;
              return (
                <SplitLineRow
                  key={`${line.lineId}-${revisions[line.lineId] ?? 0}`}
                  line={line}
                  index={i}
                  parentSign={parentSign}
                  categories={categories}
                  onAmountChange={handleAmountChange}
                  onCategoryChange={handleCategoryChange}
                  onRemove={handleRemove}
                  amountInputRef={
                    isPendingFocus
                      ? (el) => {
                          if (el) {
                            el.focus();
                            pendingFocusLineId.current = null;
                          }
                        }
                      : undefined
                  }
                />
              );
            })}
          </div>

          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={handleAddLine}
              className="text-sm text-primary hover:underline"
            >
              + Add line
            </button>

            <div aria-live="polite">
              <button
                type="button"
                onClick={handleAssignRemainder}
                disabled={remainder === 0 || lines.length === 0}
                className={cn(
                  'text-sm font-medium disabled:cursor-default',
                  balanceState === 'balanced' && 'text-success',
                  balanceState === 'remaining' && 'text-warning',
                  balanceState === 'over' && 'text-error'
                )}
              >
                {balanceState === 'balanced' && 'Balanced ✓'}
                {/* A size with a label (Balanced / Remaining / Over by), never a lone signed number. */}
                {balanceState === 'remaining' && `Remaining ${formatShekels(remainder)}`}
                {balanceState === 'over' && `Over by ${formatShekels(remainder)}`}
              </button>
            </div>
          </div>

          <div role="status" id={statusId} className="min-h-4 text-xs text-text-muted">
            {blockingMessage}
          </div>

          <div className="flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={onCancel}>
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={handleSave}
              disabled={!validation.ok}
              aria-describedby={statusId}
            >
              Save split
            </Button>
          </div>
        </div>
      </td>
    </tr>
  );
}
