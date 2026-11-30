/**
 * Layout shared by the review page's tables, header and footer, so they stay aligned.
 */

/** The review page's content width — tables, context header and import footer. */
export const REVIEW_MAX_WIDTH = 'max-w-[1680px]';

/**
 * The review tables' column widths (README "Review & triage"), one `<colgroup>` per `<table>`
 * (colgroup is per-table) so the pending-only view keeps the widths:
 * checkbox · confidence · provider · date · amount · payee(flex) · category · memo · actions.
 * Payee has no width, so it absorbs the remainder. Category is 36% so most real category full
 * names (the live budget's p90 is ~72 chars) fit on one line; longer ones wrap inside the cell.
 * Memo is 18% and grows downward (MemoInput).
 * NB: cols are newline-separated with no trailing same-line comments — a space between <col/>
 * tags becomes a whitespace text node, which is invalid inside <colgroup> (hydration error).
 */
export function ReviewColGroup() {
  return (
    <colgroup>
      <col style={{ width: 36 }} />
      <col style={{ width: 40 }} />
      <col style={{ width: 38 }} />
      <col style={{ width: 68 }} />
      <col style={{ width: 104 }} />
      <col />
      <col style={{ width: '36%' }} />
      <col style={{ width: '18%' }} />
      <col style={{ width: 92 }} />
    </colgroup>
  );
}
