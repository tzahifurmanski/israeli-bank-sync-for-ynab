'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, AlertTriangle, ExternalLink, Loader2 } from 'lucide-react';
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
import { Progress } from '@/components/ui/progress';
import { useSessionStore } from '@/stores/session-store';
import { useJourneyStore } from '@/stores/journey-store';
import { useDemoMode } from '@/lib/demo-context';
import { apiFetch, failureText } from '@/lib/api-fetch';
import { DUPLICATE_IMPORT_ID_NOTE } from '@sync/review-table-view';
import { formatAmount } from '@sync/money-format';
import { toMilliunits } from '@sync/milliunits';
import { fromStoreNotices } from '@sync/review-notices';
import { splitApprovedByReadiness } from '@/lib/import-readiness';
import type { ImportRouteResponse, SyncSession } from '@sync/types';

type ImportPhase = 'confirming' | 'importing' | 'success' | 'error';

/**
 * Shown instead of a Retry when the import route answered that YNAB has (`ynabWritten`) or may
 * have (`ynabMayHaveWritten`, an unanswered create) rows from this import but the review could not
 * be saved: the rows still read approved, and importing them again could create second copies.
 */
export const DO_NOT_REIMPORT_TEXT =
  'YNAB has, or may have, rows from this import, but the review could not be saved. Do not import again: sync the account again to see what YNAB has.';

/** The fields of an import route error body this dialog reads. */
interface ImportErrorBody {
  error?: string;
  reason?: string;
  ynabWritten?: boolean;
  ynabMayHaveWritten?: boolean;
}

/** Did the route say YNAB has, or may have, writes the session file does not show? */
function wroteUnsaved(body: ImportErrorBody): boolean {
  return body.ynabWritten === true || body.ynabMayHaveWritten === true;
}

interface ImportError {
  /** Account name (set-mode) or payee/row label (single-mode). */
  label: string;
  error: string;
}

interface ImportResult {
  created: number;
  updated: number;
  duplicatesSkipped: number;
  /** The payee of each row YNAB refused as a duplicate import id (with its account in set-mode),
   *  so the success step can say which rows are now ignored and why. */
  duplicateLabels: string[];
  /** Sessions skipped because they were already fully imported (set-mode 409). */
  alreadyImported: number;
  errors: ImportError[];
  /** Accounts in THIS import, frozen at the start: a reload afterwards drops finished sessions. */
  accountCount: number;
}

interface ImportDialogProps {
  /** Single-session mode (unchanged behavior). */
  sessionId?: string;
  /** Set-mode: import several sessions (one per account) in one flow. */
  sessionIds?: string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Set-mode only: called when the success step is left (button or Escape) — even when every
   * session was already imported (0 rows created/updated) — with the ids of every session this
   * dialog was given. The /review caller ignores the ids and uses the call itself as the
   * close-the-loop signal (close leftover sessions, go home).
   */
  onImported?: (importedSessionIds: string[]) => void;
}

export function ImportDialog({
  sessionId,
  sessionIds,
  open,
  onOpenChange,
  onImported,
}: ImportDialogProps) {
  const activeSession = useSessionStore((s) => s.activeSession);
  const activeSessions = useSessionStore((s) => s.activeSessions);
  const fetchSession = useSessionStore((s) => s.fetchSession);
  const fetchSessionsForReview = useSessionStore((s) => s.fetchSessionsForReview);
  const reviewScope = useSessionStore((s) => s.reviewScope);
  const addReviewNotices = useJourneyStore((s) => s.addReviewNotices);
  const demo = useDemoMode();
  const [phase, setPhase] = useState<ImportPhase>('confirming');
  const [progress, setProgress] = useState(0);
  const [progressLabel, setProgressLabel] = useState('');
  const [result, setResult] = useState<ImportResult | null>(null);
  const [errorMessage, setErrorMessage] = useState('');
  // An account's import reached YNAB (or may have) but its session was not saved, so
  // Import must not be offered again from here.
  const [unsavedWrite, setUnsavedWrite] = useState(false);
  // The sessions an import started with, held from the press of Import until the dialog is
  // left. The store can reload under an open dialog (the review screens refresh on window
  // focus), and after an import its rows read `imported`: /review then passes no session ids
  // at all. Without this the dialog rendered nothing and `onImported` was never called.
  const [startedWith, setStartedWith] = useState<SyncSession[] | null>(null);

  const setMode = sessionIds !== undefined;

  // The sessions this dialog operates on: the ones an import started with, else resolved from
  // the store by mode.
  const sessions: SyncSession[] = useMemo(() => {
    if (startedWith) return startedWith;
    if (setMode) {
      const ids = new Set(sessionIds);
      return activeSessions.filter((s) => ids.has(s.id));
    }
    return activeSession ? [activeSession] : [];
  }, [startedWith, setMode, sessionIds, activeSessions, activeSession]);

  const sessionsById = useMemo(() => {
    const m = new Map<string, SyncSession>();
    for (const s of sessions) m.set(s.id, s);
    return m;
  }, [sessions]);

  if (sessions.length === 0) return null;

  // Aggregate the approved/skipped/net across every session in scope. `approvedNew`/
  // `approvedPending` here are GENUINELY ready rows only — a row that says `approved` but is no
  // longer importable (category cleared, split removed, transfer target dropped) is excluded and
  // counted in `notReady` instead, so the confirm count/net amount and what actually gets
  // imported can never disagree. See `@/lib/import-readiness` (shared with `ImportFooter`).
  const { approvedNew, approvedPending, notReady } = splitApprovedByReadiness(sessions);
  const skippedCount = sessions.reduce(
    (n, s) =>
      n +
      s.newTransactions.filter((t) => t.reviewStatus === 'skipped').length +
      s.pendingUpdates.filter((t) => t.reviewStatus === 'skipped').length,
    0
  );
  const totalApproved = approvedNew.length + approvedPending.length;
  // Summed in milliunits, exact; the formatter makes the text.
  const net = formatAmount(
    [...approvedNew, ...approvedPending].reduce(
      (sum, t) => sum + toMilliunits(t.provider.amount),
      0
    )
  );
  const accountCount = new Set(sessions.map((s) => s.ynabAccountId)).size;
  // Single-session mode holds exactly one session here (the empty case returned above).
  const scopeLabel = setMode
    ? `${accountCount} account${accountCount !== 1 ? 's' : ''}`
    : (sessions[0]?.ynabAccountName ?? '');

  const handleImport = async () => {
    setPhase('importing');
    setProgress(0);
    setStartedWith(sessions);
    const ids = sessions.map((s) => s.id);
    const agg: ImportResult = {
      created: 0,
      updated: 0,
      duplicatesSkipped: 0,
      duplicateLabels: [],
      alreadyImported: 0,
      errors: [],
      accountCount,
    };

    try {
      for (const [i, sid] of ids.entries()) {
        const accountName = sessionsById.get(sid)?.ynabAccountName ?? sid;
        setProgressLabel(
          setMode ? `Importing ${accountName}…` : 'Creating & updating transactions…'
        );

        const res = await apiFetch(`/api/sessions/${sid}/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        });

        if (res.ok) {
          // Partial: the route always sends all five fields, but e2e stubs may send a subset.
          const data = (await res.json()) as Partial<ImportRouteResponse>;
          // What the captures after this account's import had to say (a failure, a store file
          // set aside): kept by the journey store, so the notice outlives this dialog and the
          // navigation after it (DECISIONS #134).
          addReviewNotices(fromStoreNotices(data.storeNotices));
          agg.created += data.created ?? 0;
          agg.updated += data.updated ?? 0;
          // rowIds are authoritative; fall back to the count-only field so an older
          // stubbed response (e.g. an e2e `page.route` fixture) still works.
          agg.duplicatesSkipped += (data.duplicateRowIds ?? data.duplicateImportIds ?? []).length;
          for (const rowId of data.duplicateRowIds ?? []) {
            const payee = rowLabel(rowId, sessionsById.get(sid));
            agg.duplicateLabels.push(setMode ? `${payee} (${accountName})` : payee);
          }
          for (const e of data.errors ?? []) {
            agg.errors.push({
              label: errorLabel(e.rowId, accountName, sessionsById.get(sid)),
              error: e.error,
            });
          }
        } else {
          // silent-ok: an answer that is not JSON has no text; failureText words it from the status.
          const data = (await res.json().catch(() => ({}))) as ImportErrorBody;
          if (res.status === 409 && setMode && data.reason === 'alreadyImported') {
            // Benign re-entry: this account was already imported — skip, don't fail.
            agg.alreadyImported++;
          } else {
            if (wroteUnsaved(data)) setUnsavedWrite(true);
            if (setMode) {
              agg.errors.push({
                label: accountName,
                error: failureText(res, data.error, 'Import failed'),
              });
            } else {
              // Single-session: preserve the original hard-error behavior.
              throw new Error(failureText(res, data.error, 'Import failed'));
            }
          }
        }
        setProgress(Math.round(((i + 1) / ids.length) * 100));
      }

      setResult(agg);
      // Single-session refreshes the open session; set-mode navigates away (dashboard re-fetches).
      if (!setMode && sessionId) await fetchSession(sessionId);
      // Set-mode after a failure: some rows may have been imported or marked skipped by the server
      // while others stay approved, and the store still shows them all as approved (a click on an
      // imported row would then be refused). Reload from the server through the existing review
      // loader; a clean import needs none, the page navigates away.
      if (setMode && agg.errors.length > 0 && reviewScope.length > 0) {
        await fetchSessionsForReview(reviewScope);
      }

      const anySuccess = agg.created + agg.updated > 0;
      setPhase(!anySuccess && agg.errors.length > 0 ? 'error' : 'success');
    } catch (err) {
      setErrorMessage((err as Error).message);
      setPhase('error');
    }
  };

  // Resolve a human label for a single-mode row-level error (payee, or a sentinel).
  function errorLabel(rowId: string, accountName: string, session?: SyncSession): string {
    if (setMode) return accountName;
    if (rowId === 'batch-create') return 'New transactions';
    return rowLabel(rowId, session);
  }

  // A row's payee, or its id when the session is not loaded.
  function rowLabel(rowId: string, session?: SyncSession): string {
    const all = session ? [...session.newTransactions, ...session.pendingUpdates] : [];
    return all.find((r) => r.rowId === rowId)?.payeeName ?? rowId;
  }

  const reset = () => {
    setPhase('confirming');
    setProgress(0);
    setResult(null);
    setErrorMessage('');
    setStartedWith(null);
  };

  // Leaving the success step by ANY route — the button or Escape — is the set-mode close-the-loop
  // signal: the caller closes leftover sessions and navigates home. Before only the button
  // fired it, so Escape left those sessions open and the dashboard still flagging them.
  const handleClose = () => {
    if (setMode && phase === 'success') onImported?.(sessions.map((s) => s.id));
    reset();
    onOpenChange(false);
  };

  return (
    <AlertDialog open={open} onOpenChange={phase === 'importing' ? undefined : handleClose}>
      <AlertDialogContent>
        {phase === 'confirming' && (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>Import to YNAB</AlertDialogTitle>
              <AlertDialogDescription>
                {approvedNew.length > 0 && (
                  <span>
                    {approvedNew.length} new transaction{approvedNew.length !== 1 ? 's' : ''} to
                    create
                  </span>
                )}
                {approvedNew.length > 0 && approvedPending.length > 0 && ', '}
                {approvedPending.length > 0 && (
                  <span>
                    {approvedPending.length} pending update{approvedPending.length !== 1 ? 's' : ''}
                  </span>
                )}
                {skippedCount > 0 && <span>, {skippedCount} skipped</span>}
              </AlertDialogDescription>
            </AlertDialogHeader>

            {notReady > 0 && (
              <p className="text-sm text-warning" dir="auto">
                {notReady} approved row{notReady === 1 ? " isn't" : "s aren't"} ready (no category,
                transfer, or complete split) and will be reported, not imported.
              </p>
            )}

            <div className="space-y-2 py-2">
              <div className="flex justify-between text-sm">
                <span className="text-text-secondary">{setMode ? 'Accounts' : 'Account'}</span>
                <span className="font-medium" dir="auto">
                  {scopeLabel}
                </span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-text-secondary">Net amount</span>
                <span
                  className={`font-mono tabular-nums font-medium ${net.tone === 'in' ? 'text-success' : ''}`}
                  dir="ltr"
                >
                  {net.text}
                </span>
              </div>
            </div>

            {unsavedWrite && (
              <p className="text-sm text-warning" dir="auto">
                {DO_NOT_REIMPORT_TEXT}
              </p>
            )}

            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <Button onClick={handleImport} disabled={totalApproved === 0 || unsavedWrite}>
                Import {totalApproved} Transaction{totalApproved !== 1 ? 's' : ''}
              </Button>
            </AlertDialogFooter>
          </>
        )}

        {phase === 'importing' && (
          <div className="py-6 space-y-4 text-center">
            <Loader2 className="h-8 w-8 animate-spin mx-auto text-primary" />
            <p className="font-medium">Importing to YNAB…</p>
            <div className="space-y-2">
              <Progress value={progress} className="h-2" />
              <p className="text-xs text-text-muted" dir="auto">
                {progressLabel}
              </p>
            </div>
          </div>
        )}

        {phase === 'success' && result && (
          <>
            <div className="py-4 text-center space-y-3">
              <div className="mx-auto w-12 h-12 rounded-full bg-success/15 flex items-center justify-center">
                <CheckCircle2 className="h-6 w-6 text-success" />
              </div>
              <p className="text-lg font-semibold">{setMode ? 'All set!' : 'Import Complete'}</p>
              <p className="text-sm text-text-secondary">
                {result.created > 0 && `${result.created} created`}
                {result.created > 0 && result.updated > 0 && ', '}
                {result.updated > 0 && `${result.updated} updated`}
                {setMode &&
                  ` across ${result.accountCount} account${result.accountCount !== 1 ? 's' : ''}`}
                {result.duplicatesSkipped > 0 && `, ${result.duplicatesSkipped} duplicates skipped`}
                {result.alreadyImported > 0 && `, ${result.alreadyImported} already imported`}
              </p>
              {demo && (
                <p className="text-sm text-text-secondary">
                  These rows went to the demo&apos;s stand-in budget, not to YNAB.
                </p>
              )}
              {result.duplicateLabels.length > 0 && (
                <p className="text-sm text-text-secondary" dir="auto">
                  {DUPLICATE_IMPORT_ID_NOTE} Ignored from now on:{' '}
                  {result.duplicateLabels.join(', ')}.
                </p>
              )}
              {unsavedWrite && (
                <p className="text-sm text-warning" dir="auto">
                  {DO_NOT_REIMPORT_TEXT}
                </p>
              )}
              {result.errors.length > 0 && (
                <div className="text-sm text-warning text-left">
                  <div className="flex items-center gap-2 justify-center mb-1">
                    <AlertTriangle className="h-4 w-4" />
                    {result.errors.length} failed
                  </div>
                  <div className="max-h-32 overflow-y-auto space-y-1">
                    {result.errors.map((err, i) => (
                      <div
                        key={i}
                        className="text-xs font-mono bg-surface-raised rounded px-2 py-1"
                        dir="auto"
                      >
                        {err.label}: {err.error}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <AlertDialogFooter>
              {setMode ? (
                <Button variant="outline" onClick={handleClose}>
                  Back to dashboard
                </Button>
              ) : (
                <Link href="/">
                  <Button variant="outline" onClick={handleClose}>
                    Back to Sessions
                  </Button>
                </Link>
              )}
              {!demo && (
                <a href="https://app.ynab.com" target="_blank" rel="noopener noreferrer">
                  <Button>
                    Open YNAB
                    <ExternalLink className="h-3.5 w-3.5" />
                  </Button>
                </a>
              )}
            </AlertDialogFooter>
          </>
        )}

        {phase === 'error' && (
          <>
            <div className="py-4 text-center space-y-3">
              <div className="mx-auto w-12 h-12 rounded-full bg-error/15 flex items-center justify-center">
                <AlertTriangle className="h-6 w-6 text-error" />
              </div>
              <p className="text-lg font-semibold">Import Failed</p>
              {errorMessage && (
                <p className="text-sm text-text-secondary font-mono bg-surface-raised rounded px-3 py-2 text-left">
                  {errorMessage}
                </p>
              )}
              {unsavedWrite && (
                <p className="text-sm text-warning" dir="auto">
                  {DO_NOT_REIMPORT_TEXT}
                </p>
              )}
              {result && result.errors.length > 0 && (
                <div className="text-sm text-text-secondary text-left">
                  {(result.created > 0 || result.updated > 0) && (
                    <p className="mb-2">
                      {result.created + result.updated} imported successfully.{' '}
                      {result.errors.length} failed.
                    </p>
                  )}
                  <div className="max-h-32 overflow-y-auto space-y-1">
                    {result.errors.map((err, i) => (
                      <div
                        key={i}
                        className="text-xs font-mono bg-surface-raised rounded px-2 py-1"
                        dir="auto"
                      >
                        {err.label}: {err.error}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <AlertDialogFooter>
              <Button variant="outline" onClick={handleClose}>
                Back to Review
              </Button>
              {/* Never offer a retry when YNAB has, or may have, rows the review does not show. */}
              {!unsavedWrite && <Button onClick={reset}>Retry</Button>}
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
