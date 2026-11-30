/**
 * Shown in the category cell in place of the picker when a row is an inter-account transfer.
 * A transfer takes no category in YNAB ("Category not needed"); this locked pill makes that
 * intentional state visible (an empty cell would read as "forgotten") and exposes the reason
 * to screen readers via the linked hint. The selection in the payee picker is the mode switch;
 * this replacement is the mode indicator.
 */
export function TransferCategoryPill({ hintId }: { hintId: string }) {
  return (
    <>
      <span
        className="inline-flex items-center rounded-md bg-surface-raised px-2 py-0.5 text-xs text-text-muted opacity-70 cursor-default select-none"
        aria-disabled="true"
        aria-describedby={hintId}
      >
        Transfer · N/A
      </span>
      <span id={hintId} className="sr-only">
        Category is not used for transfer transactions
      </span>
    </>
  );
}
