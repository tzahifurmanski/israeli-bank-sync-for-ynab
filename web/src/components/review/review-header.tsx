'use client';

import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useSessionStore } from '@/stores/session-store';
import { splitApprovedByReadiness } from '@/lib/import-readiness';
import { sessionCardStatus } from '@sync/session-card-view';

interface ReviewHeaderProps {
  onImport?: () => void;
  /**
   * Opens the finish-review confirmation. Replaces Import when nothing is approved, so a
   * session where everything was rejected can still be closed out (otherwise it stays in
   * `pending_review` and the account keeps showing work on the dashboard).
   */
  onFinish?: () => void;
  /**
   * The session is finished (`isSessionDone`): nothing can be imported or finished
   * again, so the header says it is finished instead of offering Import or Finish review.
   */
  readOnly?: boolean;
}

export function ReviewHeader({ onImport, onFinish, readOnly = false }: ReviewHeaderProps) {
  const activeSession = useSessionStore((s) => s.activeSession);

  if (!activeSession) return null;

  // "approved" alone isn't enough — a row can say `approved` while no longer being
  // importable (its category cleared, its split removed, its transfer target dropped). This is
  // the single-session twin of `ImportFooter`'s count — see `@/lib/import-readiness`. Only
  // GENUINELY ready rows count toward the button label AND gate the Import/Finish switch; the
  // rest are surfaced via the "Not ready" hint instead of silently inflating the count.
  const { approvedNew, approvedPending, notReady } = splitApprovedByReadiness([activeSession]);
  const approvedCount = approvedNew.length + approvedPending.length;

  return (
    <div className="sticky top-0 z-40 bg-background/95 backdrop-blur-sm border-b border-border">
      <div className="max-w-7xl mx-auto px-6 h-14 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Link href="/">
            <Button variant="ghost" size="icon-sm" aria-label="Back to dashboard">
              <ArrowLeft className="h-4 w-4" />
            </Button>
          </Link>
          <div>
            <h1 className="text-sm font-semibold text-text-primary">
              {activeSession.ynabAccountName}
            </h1>
            <p className="text-xs text-text-muted">{activeSession.provider}</p>
          </div>
        </div>

        {readOnly ? (
          <span
            className="rounded-full bg-surface-raised px-2.5 py-1 text-xs font-semibold text-text-secondary"
            title="This review is finished and can no longer be changed"
          >
            Finished · {sessionCardStatus(activeSession).label}
          </span>
        ) : approvedCount === 0 ? (
          <Button variant="outline" onClick={onFinish}>
            Finish review
          </Button>
        ) : (
          <div className="flex items-center gap-3">
            {notReady > 0 && (
              <span className="text-xs text-warning" dir="auto">
                Not ready {notReady}
              </span>
            )}
            <Button onClick={onImport}>Import All Approved ({approvedCount})</Button>
          </div>
        )}
      </div>
    </div>
  );
}
