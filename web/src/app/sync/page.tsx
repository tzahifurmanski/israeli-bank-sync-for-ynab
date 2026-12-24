'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { toast } from 'sonner';
import { SyncProgress, type SyncPlanItem } from '@/components/dashboard/sync-progress';
import { apiFetch } from '@/lib/api-fetch';
import {
  createRealSyncRunner,
  planItemsFromJobState,
  type CancelOutcome,
  type JobKind,
} from '@/lib/sync-runner';
import { useJourneyStore } from '@/stores/journey-store';
import type { JobState } from '@sync/sync-events';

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
  const searchParams = useSearchParams();
  const rawJob = searchParams.get('job')?.trim();
  const attachJobId = rawJob && rawJob.length > 0 ? rawJob : undefined;
  const queryKind: JobKind = searchParams.get('kind') === 'check' ? 'check' : 'sync';
  const plan = useJourneyStore((s) => s.plan);
  // The lookback snapshotted by setSyncPlan at launch time — stable for the life
  // of this screen (only the dashboard's launch gesture writes it), so a dropdown
  // change elsewhere can never recreate the runner and cancel the in-flight job.
  const launchMonths = useJourneyStore((s) => s.launchMonths);

  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [attached, setAttached] = useState<{
    jobId: string;
    kind: JobKind;
    plan: SyncPlanItem[];
  } | null>(null);

  const matchesLiveLaunch = Boolean(attachJobId && plan.length > 0 && activeJobId === attachJobId);

  useEffect(() => {
    if (!attachJobId || matchesLiveLaunch) {
      if (!attachJobId) setAttached(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const res = await apiFetch(`/api/sync/status?job=${encodeURIComponent(attachJobId)}`);
        if (!res.ok) {
          if (!cancelled) router.replace('/');
          return;
        }
        const job = (await res.json()) as JobState;
        if (!cancelled) {
          setAttached({
            jobId: attachJobId,
            kind: job.kind === 'check' ? 'check' : queryKind,
            plan: planItemsFromJobState(job),
          });
        }
      } catch {
        /* silent-ok: status attach failed or server unreachable; return to dashboard */
        if (!cancelled) router.replace('/');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attachJobId, matchesLiveLaunch, queryKind, router]);

  const isAttaching = Boolean(attachJobId && !matchesLiveLaunch);
  const activeKind: JobKind = isAttaching ? (attached?.kind ?? queryKind) : queryKind;
  const activePlan = isAttaching ? attached?.plan : plan;

  // Memoize launch and attach runners separately so switching to ?job=<current> keeps the
  // launch runner instance stable and never triggers SyncProgress's unmount cancel.
  const launchRunner = useMemo(
    () =>
      process.env.NEXT_PUBLIC_REAL_SYNC === '1'
        ? createRealSyncRunner({ months: launchMonths, kind: queryKind })
        : undefined,
    [launchMonths, queryKind]
  );

  const attachRunner = useMemo(
    () =>
      isAttaching && attachJobId
        ? createRealSyncRunner({ attachJobId, kind: activeKind })
        : undefined,
    [isAttaching, attachJobId, activeKind]
  );

  const realRunner = isAttaching ? attachRunner : launchRunner;

  const retryRunner = useMemo(
    () =>
      isAttaching ? createRealSyncRunner({ months: launchMonths, kind: activeKind }) : undefined,
    [isAttaching, launchMonths, activeKind]
  );

  // Mount-only guard for normal launches (no `?job=`): if the store has no plan, go home.
  useEffect(() => {
    if (!attachJobId && useJourneyStore.getState().plan.length === 0) router.replace('/');
  }, [attachJobId, router]);

  if (isAttaching) {
    if (attached?.jobId !== attachJobId) return null;
  } else if (plan.length === 0) {
    return null;
  }

  const effectivePlan = activePlan ?? [];

  // `accountsWithWork` is computed inside <SyncProgress> from the live snapshot
  // (real runner) or the plan seeds (simulated) — so this navigates to exactly the
  // accounts that actually produced reviewable transactions.
  const handleComplete = (accountsWithWork: string[]) => {
    const { clearSync } = useJourneyStore.getState();
    if (activeKind === 'check' || accountsWithWork.length === 0) {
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
    void outcome.then((how) => announceCancel(activeKind, how));
  };

  const progressKey = matchesLiveLaunch ? 'launch' : (attachJobId ?? 'launch');

  return (
    <SyncProgress
      key={progressKey}
      plan={effectivePlan}
      onComplete={handleComplete}
      onCancel={handleCancel}
      runner={realRunner}
      rerunRunner={retryRunner}
      onJobId={setActiveJobId}
      kind={activeKind}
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
