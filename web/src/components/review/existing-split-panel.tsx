import { toMilliunits } from '@sync/matcher';
import { formatAmount } from '@sync/money-format';
import type { YnabSubTransaction } from '@sync/types';

export interface ExistingSplitPanelProps {
  /** The EXISTING YNAB split's own sub-lines — always non-empty when this renders. */
  subtransactions: readonly YnabSubTransaction[];
  /** The split PARENT's own amount, in milliunits (`ynabTransaction.amount`). */
  ynabAmountMilli: number;
  /** The bank-fetched amount for this update, in CURRENCY units (`row.provider.amount`) — used
   *  ONLY to detect (and explain) a mismatch against `ynabAmountMilli`. Never itself editable
   *  or "fixed" here: YNAB ignores amount edits on a split update (measured, not guessed —
   *  see `PENDING_SPLIT_CONVERSION_SUPPORTED`'s doc in splits.ts), so a "fix amount" control
   *  would silently do nothing and mislead the user into thinking it worked. */
  bankAmount: number;
}

/**
 * Read-only listing of an EXISTING YNAB split's sub-lines, rendered inside a pending row's
 * expandable detail sub-row (`PendingUpdateRow`'s "Updating existing: …" block) whenever that
 * existing transaction is itself a split. Never offers a category picker for the sub-lines —
 * see `CategoryCell`'s `existingSplitLines` branch for why — and never offers to "fix" the
 * amount mismatch banner below, because there is nothing a click here could actually change.
 */
export function ExistingSplitPanel({
  subtransactions,
  ynabAmountMilli,
  bankAmount,
}: ExistingSplitPanelProps) {
  const totalMilli = subtransactions.reduce((acc, s) => acc + s.amount, 0);
  const amountsDiffer = toMilliunits(bankAmount) !== ynabAmountMilli;

  return (
    <div className="mt-2 flex flex-col gap-1 text-xs">
      {subtransactions.map((s) => (
        <div key={s.id} className="flex items-center justify-between gap-3">
          <span className="truncate" dir="auto">
            <span>{s.category_name ?? 'Uncategorized'}</span>
            {s.memo && <span className="text-text-muted"> — {s.memo}</span>}
          </span>
          <span className="font-mono tabular-nums whitespace-nowrap" dir="ltr">
            {formatAmount(s.amount).text}
          </span>
        </div>
      ))}
      <div className="flex items-center justify-between gap-3 border-t border-border pt-1 font-medium text-text-secondary">
        <span>Total</span>
        <span className="font-mono tabular-nums whitespace-nowrap" dir="ltr">
          {formatAmount(totalMilli).text}
        </span>
      </div>
      {amountsDiffer && (
        <p role="status" className="mt-1 rounded-md bg-warning/10 px-2 py-1 text-warning">
          YNAB ignores amount changes on split transactions — importing this update changes the
          payee and memo only.
        </p>
      )}
    </div>
  );
}
