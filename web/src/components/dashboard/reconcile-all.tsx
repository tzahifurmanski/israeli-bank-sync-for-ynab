'use client';

import { useState } from 'react';
import { Scale } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { billDayLabel, type ReconcileChipData } from '@/components/reconcile/reconcile-chip';
import { RECONCILE_LOCK_SENTENCE, countOf } from '@/components/reconcile/reconcile-account';
import { differingRows, postReconcile, type BillConfirmation } from '@/lib/reconcile-client';
import { formatAmount } from '@sync/money-format';
import type { ReconcileCheckView } from '@/lib/reconcile-status';

/** The chip data plus what "Reconcile all matching" reads of an account's view. */
export interface ReconcileAllView extends ReconcileChipData {
  ynabAccountName?: string;
  check?: ReconcileCheckView | null;
  /** Its last sync has rows waiting for review: the server refuses a check of it. */
  waitingRows?: boolean;
  /** How many of a card's bill rows a reconcile would lock; the card's request names it. */
  reconcileCount?: number;
}

interface Candidate {
  id: string;
  name: string;
  balanceMilli: number;
  checkedAt: string;
  /** A bill account: its bill and how many rows its view says would lock (it has no payment to
   *  clear). The dialog lists both instead of an amount, with the bill as `day` (`12 Dec`), and
   *  the request names them. */
  bill?: BillConfirmation & { day: string };
}

/** What "Reconcile all matching" would do: its dialog shows it and its requests send it. */
interface ReconcileAllPlan {
  candidates: Candidate[];
  leftOut: number;
}

/**
 * The accounts "Reconcile all matching" would reconcile (state `matches`, no differing row, no payment
 * still to clear; a bill check is listed by its bill), and
 * how many matching accounts it leaves out because rows still differ from the bank.
 */
export function reconcileAllPlan(views: readonly ReconcileAllView[]): ReconcileAllPlan {
  const candidates: Candidate[] = [];
  let leftOut = 0;
  for (const v of views) {
    const check = v.check ?? null;
    const balance = check?.providerBalanceMilli ?? null;
    if (v.state !== 'matches' || check === null || balance === null) continue;
    // A bill that waits for a payment to be cleared is never reconciled by this button.
    if (check.paymentsToClear.length > 0) continue;
    const billingDate = check.bill?.billingDate ?? '';
    const day = check.basis === 'bill' ? billDayLabel(billingDate) : null;
    if (check.basis === 'bill' && day === null) continue;
    if (differingRows(check, new Set()) > 0) {
      leftOut += 1;
      continue;
    }
    candidates.push({
      id: v.ynabAccountId,
      name: v.ynabAccountName ?? v.ynabAccountId,
      balanceMilli: balance,
      checkedAt: check.checkedAt,
      ...(day !== null
        ? {
            bill: {
              day,
              expectedRows: v.reconcileCount ?? 0,
              expectedBillingDate: billingDate,
            },
          }
        : {}),
    });
  }
  return { candidates, leftOut };
}

/**
 * "Reconcile all matching (n)" beside "Check balances", with its confirm dialog. On confirm it
 * posts each account in turn (never in parallel) and lists each failure under the button. The
 * dialog is open exactly while a snapshot of the plan exists: a refetch while it is open neither
 * changes, closes nor reopens it, and the server refuses what moved since.
 */
export function ReconcileAll({
  views,
  onReconciled,
}: {
  views: readonly ReconcileAllView[];
  onReconciled?: (() => void) | undefined;
}) {
  const plan = reconcileAllPlan(views);
  const [confirm, setConfirm] = useState<ReconcileAllPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [failures, setFailures] = useState<string[]>([]);

  const run = async (candidates: readonly Candidate[]) => {
    setBusy(true);
    setFailures([]);
    const failed: string[] = [];
    for (const c of candidates) {
      const result = await postReconcile(c.id, c.balanceMilli, c.checkedAt, c.bill);
      if (!result.ok) failed.push(`${c.name}: ${result.error}`);
    }
    setFailures(failed);
    setBusy(false);
    onReconciled?.();
  };

  return (
    <>
      {plan.candidates.length > 0 && (
        <Button size="lg" variant="outline" disabled={busy} onClick={() => setConfirm(plan)}>
          <Scale className="size-[18px]" /> Reconcile all matching ({plan.candidates.length})
        </Button>
      )}
      {confirm !== null && (
        <AlertDialog open onOpenChange={(open) => !open && setConfirm(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                Reconcile {countOf(confirm.candidates.length, 'account')}?
              </AlertDialogTitle>
              <AlertDialogDescription asChild>
                <div>
                  <ul className="mb-2 flex flex-col gap-1">
                    {confirm.candidates.map((c) => (
                      <li key={c.id}>
                        {c.bill !== undefined ? (
                          `${c.name}: the ${c.bill.day} bill, ${countOf(c.bill.expectedRows, 'row')}`
                        ) : (
                          <>
                            {c.name}:{' '}
                            <span dir="ltr" className="font-mono tabular-nums">
                              {formatAmount(c.balanceMilli).text}
                            </span>
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                  <p>{RECONCILE_LOCK_SENTENCE}</p>
                  {confirm.leftOut > 0 && (
                    <p className="mt-2">
                      {countOf(confirm.leftOut, 'matching account')} with rows that differ from the
                      bank {confirm.leftOut === 1 ? 'is' : 'are'} left out. Reconcile them from
                      their page.
                    </p>
                  )}
                </div>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={() => void run(confirm.candidates)}>
                Reconcile
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {failures.length > 0 && (
        <ul role="alert" className="basis-full text-right text-xs text-[color:var(--warn-ink)]">
          {failures.map((f) => (
            <li key={f} className="break-words">
              {f}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
