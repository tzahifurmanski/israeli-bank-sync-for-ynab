'use client';

import { useSessionStore } from '@/stores/session-store';
import { Button } from '@/components/ui/button';
import { formatAmount } from '@sync/money-format';
import { toMilliunits } from '@sync/milliunits';
import { splitApprovedByReadiness } from '@/lib/import-readiness';
import { REVIEW_MAX_WIDTH } from './review-layout';

/**
 * Sticky cross-account import footer (README §"Review & triage"). Totals are over
 * the WHOLE review scope (every loaded session, regardless of the active account
 * chip / tab) because import is a scope-level action: clicking "Import" sends all
 * approved rows across all accounts. Net is signed (−₪ outflow / +₪ inflow).
 */
interface ImportFooterProps {
  /** Opens the import dialog in set-mode. */
  onImport: () => void;
  /**
   * Opens the finish-review confirmation. Shown INSTEAD of Import when nothing is
   * approved — otherwise a review where every row was rejected has no way to end, and the
   * account stays flagged on the dashboard forever.
   */
  onFinish: () => void;
}

export function ImportFooter({ onImport, onFinish }: ImportFooterProps) {
  const activeSessions = useSessionStore((s) => s.activeSessions);

  // "approved" alone isn't enough — a row can say `approved` while no longer being
  // importable (its category cleared, its split removed, its transfer target dropped). Only
  // GENUINELY ready rows count toward "Import N"/the net amount; `notReady` surfaces the rest
  // instead of silently vanishing from the count. See `@/lib/import-readiness`.
  const { approvedNew, approvedPending, notReady } = splitApprovedByReadiness(activeSessions);
  const approved = approvedNew.length + approvedPending.length;
  // Summed in milliunits, exact; the formatter makes the text.
  const net = formatAmount(
    [...approvedNew, ...approvedPending].reduce(
      (sum, t) => sum + toMilliunits(t.provider.amount),
      0
    )
  );

  return (
    <footer className="sticky bottom-0 z-40 border-t border-border bg-surface/80 backdrop-blur supports-[backdrop-filter]:bg-surface/60">
      <div className={`${REVIEW_MAX_WIDTH} mx-auto flex items-center gap-6 px-6 py-3`}>
        <Stat label="Approved" value={approved} />
        <Stat label="To create" value={approvedNew.length} />
        <Stat label="To update" value={approvedPending.length} />
        {notReady > 0 && <Stat label="Not ready" value={notReady} />}
        <div className="flex flex-col">
          <span className="text-xs uppercase tracking-wider text-text-muted">Net amount</span>
          <span
            className={`font-mono tabular-nums text-lg font-semibold ${net.tone === 'in' ? 'text-success' : 'text-text-primary'}`}
            dir="ltr"
          >
            {net.text}
          </span>
        </div>

        <div className="flex-1" />

        {approved === 0 ? (
          <Button size="lg" variant="outline" onClick={onFinish}>
            Finish review
          </Button>
        ) : (
          <Button size="lg" onClick={onImport} className="shadow-[var(--sh-brand)]">
            Import {approved} to YNAB
          </Button>
        )}
      </div>
    </footer>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex flex-col">
      <span className="text-xs uppercase tracking-wider text-text-muted">{label}</span>
      <span className="text-lg font-semibold tabular-nums">{value}</span>
    </div>
  );
}
