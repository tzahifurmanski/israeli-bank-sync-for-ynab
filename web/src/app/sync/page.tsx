'use client';

import { useEffect, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { SyncProgress } from '@/components/dashboard/sync-progress';
import { createRealSyncRunner } from '@/lib/sync-runner';
import { useJourneyStore } from '@/stores/journey-store';

/**
 * /sync — the "watch it happen" screen. Reads the ephemeral plan the dashboard
 * stashed in the journey store, drives it via <SyncProgress>, then routes:
 *   • accounts with work → /review?accounts=…
 *   • no work at all → back to the dashboard.
 *   • "Cancel sync" → confirm → the job is cancelled → back to the dashboard. Accounts
 *     that finished before the cancel keep their sessions there.
 *
 * Runner selection (the only place the real vs simulated choice is made):
 *   NEXT_PUBLIC_REAL_SYNC=1 → the real-events runner (live bank fetch).
 *   otherwise (default)     → the simulated timer, so CI + the Playwright journey
 *                             never hit real banks.
 *
 * A direct visit or refresh has no plan (the store is in-memory) → return home.
 */
export default function SyncPage() {
  const router = useRouter();
  const plan = useJourneyStore((s) => s.plan);
  // The lookback snapshotted by setSyncPlan at launch time — stable for the life
  // of this screen (only the dashboard's launch gesture writes it), so a dropdown
  // change elsewhere can never recreate the runner and cancel the in-flight job.
  const launchMonths = useJourneyStore((s) => s.launchMonths);

  // Memoize so the SyncProgress effect doesn't restart each render.
  const realRunner = useMemo(
    () =>
      process.env.NEXT_PUBLIC_REAL_SYNC === '1'
        ? createRealSyncRunner({ months: launchMonths })
        : undefined,
    [launchMonths]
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
    if (accountsWithWork.length === 0) {
      router.replace('/'); // nothing to triage — calm dashboard
    } else {
      router.replace(`/review?accounts=${accountsWithWork.map(encodeURIComponent).join(',')}`);
    }
    clearSync();
  };

  // <SyncProgress> has already sent the cancel before calling this.
  const handleCancel = () => {
    router.replace('/');
    useJourneyStore.getState().clearSync();
    toast('Sync cancelled', {
      description: 'Accounts that finished before the cancel are ready to review on the dashboard.',
    });
  };

  return (
    <SyncProgress
      plan={plan}
      onComplete={handleComplete}
      onCancel={handleCancel}
      runner={realRunner}
    />
  );
}
