'use client';

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { useSessionStore } from '@/stores/session-store';
import { useJourneyStore } from '@/stores/journey-store';
import { fromStoreNotices } from '@sync/review-notices';

interface FinishReviewDialogProps {
  /** Sessions to close — every one still open in the current review scope. */
  sessionIds: string[];
  /**
   * Every row in those sessions. The dialog derives its own count so the two callers don't
   * each repeat the same filter.
   */
  rows: Array<{ reviewStatus: string }>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called after every session closed successfully. */
  onFinished: () => void;
}

/**
 * Confirms finishing a review that imports nothing.
 *
 * The two kinds of un-imported row have different fates, and the dialog says which is which
 * before an account goes calm on the dashboard: a row the user Ignored (the ✕, `skipped`) is
 * recorded and never offered again — it stays visible, restorable, in the next session's
 * "Ignored" group — while a row left untriaged is "not now" and comes back on the next sync.
 */
export function FinishReviewDialog({
  sessionIds,
  rows,
  open,
  onOpenChange,
  onFinished,
}: FinishReviewDialogProps) {
  const closeSessions = useSessionStore((s) => s.closeSessions);
  const addReviewNotices = useJourneyStore((s) => s.addReviewNotices);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ignoredCount = rows.filter((r) => r.reviewStatus === 'skipped').length;
  const returningCount = rows.filter((r) => r.reviewStatus === 'pending').length;
  const txns = (n: number) => `${n} transaction${n === 1 ? '' : 's'}`;

  const handleConfirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const { storeNotices, failed } = await closeSessions(sessionIds);
      // What the close said about the ledger outlives this dialog and the navigation after it.
      addReviewNotices(fromStoreNotices(storeNotices));
      if (failed.length > 0) {
        // Stay: the person is here to finish, and pressing the button again retries (a close
        // that already went through is idempotent). Name the account when there are several.
        setError(
          failed
            .map((f) => (sessionIds.length > 1 ? `${f.accountName}: ${f.message}` : f.message))
            .join(' ')
        );
        return;
      }
      onOpenChange(false);
      onFinished();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to finish the review');
    } finally {
      setBusy(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Finish review without importing?</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2 text-sm">
              <p>Nothing will be sent to YNAB and this review will be marked done.</p>
              {ignoredCount > 0 && (
                <p className="text-text-secondary">
                  The <strong>{txns(ignoredCount)}</strong> you ignored won&apos;t be offered again
                  (you can restore them from the &ldquo;Ignored&rdquo; group).
                </p>
              )}
              {returningCount > 0 && (
                <p className="text-text-secondary">
                  The <strong>{txns(returningCount)}</strong> you didn&apos;t triage will be offered
                  again on the next sync.
                </p>
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>

        {error && <p className="text-sm text-error">{error}</p>}

        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button onClick={handleConfirm} disabled={busy}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            {busy ? 'Finishing…' : 'Finish review'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
