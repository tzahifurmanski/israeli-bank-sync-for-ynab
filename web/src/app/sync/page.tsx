'use client';

import { Suspense, useEffect, useMemo } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { toast } from 'sonner';
import { SyncProgress } from '@/components/dashboard/sync-progress';
import { createRealSyncRunner, type CancelOutcome, type JobKind } from '@/lib/sync-runner';
import { useJourneyStore } from '@/stores/journey-store';

/** What the dashboard says about a cancel, once the server has answered it. */
function announceCancel(kind: JobKind, outcome: CancelOutcome): void {
  const [name, results] =
    kind === 'check'
      ? ['check', 'keep their results on the dashboard']
      : ['sync', 'are ready to review on the dashboard'];
  switch (outcome) {
    case 'cancelled':
      toast(`${name === 'check' ? 'Check' : 'Sync'} cancelled`, {
        description: `Accounts that finished before the cancel ${results}.`,
      });
      return;
    case 'finished':
      toast(`The ${name} was already over`, {
        description: `Accounts that finished ${results}.`,
      });
      return;
    case 'failed':
      toast.error(`The ${name} may still be running`, {
        description: `The app did not confirm the cancel. Start the ${name} again to see: a running one is shown instead of a new one.`,
      });
  }
}

/**
 * /sync — the "watch it happen" screen. Reads the ephemeral plan the dashboard
 * stashed in the journey store, drives it via <SyncProgress>, then routes:
 *   • accounts with work → /review?accounts=…
 *   • no work at all → back to the dashboard.
 *   • "Cancel sync" → confirm → the job is cancelled → back to the dashboard. Accounts
 *     that finished before the cancel keep their sessions there.
 *
 * `?kind=check` makes it a balance check ("Checking balances"): the same screen and job
 * registry, started at `/api/reconcile/check`. It reviews and imports nothing, so a finished
 * check goes back to the dashboard and each row links to its reconcile page.
 *
 * Runner selection (the only place the real vs simulated choice is made):
 *   NEXT_PUBLIC_REAL_SYNC=1 → the real-events runner (live bank fetch).
 *   otherwise (default)     → the simulated timer, so CI + the Playwright journey
 *                             never hit real banks.
 *
 * A direct visit or refresh has no plan (the store is in-memory) → return home.
 */
function SyncScreen() {
  const router = useRouter();
  const kind = useSearchParams().get('kind') === 'check' ? 'check' : 'sync';
  const plan = useJourneyStore((s) => s.plan);
  // The lookback snapshotted by setSyncPlan at launch time — stable for the life
  // of this screen (only the dashboard's launch gesture writes it), so a dropdown
  // change elsewhere can never recreate the runner and cancel the in-flight job.
  const launchMonths = useJourneyStore((s) => s.launchMonths);

  // Memoize so the SyncProgress effect doesn't restart each render.
  const realRunner = useMemo(
    () =>
      process.env.NEXT_PUBLIC_REAL_SYNC === '1'
        ? createRealSyncRunner({ months: launchMonths, kind })
        : undefined,
    [launchMonths, kind]
  );

  // Mount-only guard. Reading via getState() (not the `plan` dep) means clearing
  // the plan on completion below does NOT re-fire this and stomp the navigation.
  useEffect(() => {
    if (useJourneyStore.getState().plan.length === 0) router.replace('/');
  }, [router]);

  if (plan.length === 0) return null;

  // `accountsWithWork` is computed inside <SyncProgress> from the live snapshot
  // (real runner) or the plan seeds (simulated) — so this navigates to exactly the
  // accounts that actually produced reviewable transactions.
  const handleComplete = (accountsWithWork: string[]) => {
    const { clearSync } = useJourneyStore.getState();
    if (kind === 'check' || accountsWithWork.length === 0) {
      router.replace('/'); // nothing to triage — calm dashboard
    } else {
      router.replace(`/review?accounts=${accountsWithWork.map(encodeURIComponent).join(',')}`);
    }
    clearSync();
  };

  // <SyncProgress> has already sent the cancel before calling this. The toast waits for the
  // server's answer and outlives this screen (the toaster is in the root layout).
  const handleCancel = (outcome: Promise<CancelOutcome>) => {
    router.replace('/');
    useJourneyStore.getState().clearSync();
    void outcome.then((how) => announceCancel(kind, how));
  };

  return (
    <SyncProgress
      plan={plan}
      onComplete={handleComplete}
      onCancel={handleCancel}
      runner={realRunner}
      kind={kind}
    />
  );
}

export default function SyncPage() {
  // useSearchParams() must sit under a Suspense boundary in the app router.
  return (
    <Suspense fallback={null}>
      <SyncScreen />
    </Suspense>
  );
}
