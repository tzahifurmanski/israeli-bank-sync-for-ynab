interface SplitSummaryPillEditableProps {
  variant: 'editable';
  lineCount: number;
  open: boolean;
  /** id of the expanded `SplitEditorRow`'s `<tr>` / group, for `aria-controls`. */
  editorId: string;
  onClick: () => void;
}

interface SplitSummaryPillReadonlyProps {
  variant: 'readonly';
  lineCount: number;
  hintId: string;
}

export type SplitSummaryPillProps = SplitSummaryPillEditableProps | SplitSummaryPillReadonlyProps;

/**
 * The category-cell pill for a split row. Two variants:
 *
 * - `editable`: a NEW row's split — an expand/collapse trigger for the inline `SplitEditorRow`.
 * - `readonly`: an EXISTING YNAB split (or a pending row, while
 *   `PENDING_SPLIT_CONVERSION_SUPPORTED` is `false`) — a locked, non-interactive pill, mirroring
 *   `TransferCategoryPill`'s idiom exactly: an empty cell would read as "forgotten", while a
 *   locked pill reads as intentional. The `sr-only` hint explains why to screen-reader users.
 */
export function SplitSummaryPill(props: SplitSummaryPillProps) {
  if (props.variant === 'readonly') {
    const { lineCount, hintId } = props;
    return (
      <>
        <span
          dir="ltr"
          className="inline-flex items-center rounded-md bg-surface-raised px-2 py-0.5 text-xs text-text-muted opacity-70 cursor-default select-none"
          aria-disabled="true"
          aria-describedby={hintId}
        >
          🔒 Split · {lineCount} lines
        </span>
        <span id={hintId} className="sr-only">
          This transaction is already split in YNAB. Sub-categories can&apos;t be changed from here.
        </span>
      </>
    );
  }

  const { lineCount, open, editorId, onClick } = props;
  return (
    <button
      type="button"
      dir="ltr"
      aria-expanded={open}
      aria-controls={editorId}
      onClick={onClick}
      className="inline-flex items-center rounded-md bg-primary/10 px-2 py-0.5 text-xs text-[color:var(--brand-ink)] hover:bg-primary/20"
    >
      ✨ Split · {lineCount} lines ▾
    </button>
  );
}
