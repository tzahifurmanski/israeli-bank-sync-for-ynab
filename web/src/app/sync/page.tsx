'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  const routerRef = useRef(router);
  routerRef.current = router;
  const searchParams = useSearchParams();
  const rawJob = searchParams.get('job')?.trim();
  const attachJobId = rawJob && rawJob.length > 0 ? rawJob : undefined;
  // A notification can change the query while the launch runner is mounted.
  // Changing its kind would dispose (and cancel) the current run and POST another.
  const [launchKind] = useState<JobKind>(() =>
    searchParams.get('kind') === 'check' ? 'check' : 'sync'
  );
  const plan = useJourneyStore((s) => s.plan);
  // The lookback snapshotted by setSyncPlan at launch time — stable for the life
  // of this screen (only the dashboard's launch gesture writes it), so a dropdown
  // change elsewhere can never recreate the runner and cancel the in-flight job.
  const launchMonths = useJourneyStore((s) => s.launchMonths);

  const [launchJobIds, setLaunchJobIds] = useState<Set<string>>(() => new Set());
  const [liveRunning, setLiveRunning] = useState(false);
  const [attached, setAttached] = useState<{
    jobId: string;
    kind: JobKind;
    months?: number | undefined;
    plan: SyncPlanItem[];
  } | null>(null);

  const matchesLiveLaunch = Boolean(attachJobId && !attached && launchJobIds.has(attachJobId));
  // Keep an attached session mounted when a retry started from it is running or when ?job=
  // names a job this screen started, so clicking its notification does not unmount and cancel it.
  const keepAttachedSession = Boolean(
    attachJobId &&
    attached &&
    attachJobId !== attached.jobId &&
    (launchJobIds.has(attachJobId) || liveRunning)
  );
  // Ignore a stale notification for an older job while the live launch is still running, so
  // clicking it does not unmount SyncProgress and cancel the active job.
  const ignoreStaleNotification = Boolean(
    attachJobId && !matchesLiveLaunch && !attached && liveRunning
  );
  const effectiveAttachJobId = ignoreStaleNotification
    ? undefined
    : keepAttachedSession
      ? attached?.jobId
      : attachJobId;

  useEffect(() => {
    if (ignoreStaleNotification) {
      routerRef.current.replace(launchKind === 'check' ? '/sync?kind=check' : '/sync');
      return;
    }
    if (keepAttachedSession && attached) {
      routerRef.current.replace(
        attached.kind === 'check'
          ? `/sync?kind=check&job=${encodeURIComponent(attached.jobId)}`
          : `/sync?job=${encodeURIComponent(attached.jobId)}`
      );
    }
  }, [ignoreStaleNotification, keepAttachedSession, attached, launchKind]);

  const fetchedAttachJobIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!effectiveAttachJobId || matchesLiveLaunch) {
      if (!effectiveAttachJobId) {
        fetchedAttachJobIdRef.current = undefined;
        setAttached(null);
      }
      return;
    }
    if (fetchedAttachJobIdRef.current === effectiveAttachJobId) return;
    fetchedAttachJobIdRef.current = effectiveAttachJobId;
    let cancelled = false;
    void (async () => {
      try {
        const res = await apiFetch(
          `/api/sync/status?job=${encodeURIComponent(effectiveAttachJobId)}`
        );
        if (!res.ok) {
          if (!cancelled) routerRef.current.replace('/');
          return;
        }
        const job = (await res.json()) as JobState;
        if (!cancelled) {
          setAttached({
            jobId: effectiveAttachJobId,
            kind: job.kind ?? 'sync',
            months: job.months,
            plan: planItemsFromJobState(job),
          });
        }
      } catch {
        /* silent-ok: status attach failed or server unreachable; return to dashboard */
        if (!cancelled) routerRef.current.replace('/');
      }
    })();
    return () => {
      cancelled = true;
      fetchedAttachJobIdRef.current = undefined;
    };
  }, [effectiveAttachJobId, matchesLiveLaunch]);

  const isAttaching = Boolean(effectiveAttachJobId && !matchesLiveLaunch);
  const activeKind: JobKind = isAttaching ? (attached?.kind ?? launchKind) : launchKind;
  const activePlan = isAttaching ? attached?.plan : plan;

  const observedJobId = attached?.jobId;
  const handleJobId = useCallback(
    (jobId: string) => {
      // Polling an existing job does not make it ours. A manual retry gets a fresh id.
      if (jobId === observedJobId) return;
      setLaunchJobIds((prev) => {
        if (prev.has(jobId)) return prev;
        const next = new Set(prev);
        next.add(jobId);
        return next;
      });
    },
    [observedJobId]
  );

  const handleRunningChange = useCallback((running: boolean) => {
    setLiveRunning(running);
  }, []);

  const setSyncRunning = useJourneyStore((s) => s.setSyncRunning);
  useEffect(() => {
    setSyncRunning(liveRunning);
    return () => setSyncRunning(false);
  }, [liveRunning, setSyncRunning]);

  // Memoize launch and attach runners separately so switching to ?job=<current> keeps the
  // launch runner instance stable and never triggers SyncProgress's unmount cancel.
  const launchRunner = useMemo(
    () =>
      process.env.NEXT_PUBLIC_REAL_SYNC === '1'
        ? createRealSyncRunner({ months: launchMonths, kind: launchKind })
        : undefined,
    [launchMonths, launchKind]
  );

  const attachRunner = useMemo(
    () =>
      isAttaching && effectiveAttachJobId
        ? createRealSyncRunner({ attachJobId: effectiveAttachJobId, kind: activeKind })
        : undefined,
    [isAttaching, effectiveAttachJobId, activeKind]
  );

  const realRunner = isAttaching ? attachRunner : launchRunner;

  const retryMonths = attached?.months ?? launchMonths;
  const retryRunner = useMemo(
    () =>
      isAttaching ? createRealSyncRunner({ months: retryMonths, kind: activeKind }) : undefined,
    [isAttaching, retryMonths, activeKind]
  );

  // Mount-only guard for normal launches (no `?job=`): if the store has no plan, go home.
  useEffect(() => {
    if (!effectiveAttachJobId && useJourneyStore.getState().plan.length === 0) router.replace('/');
  }, [effectiveAttachJobId, router]);

  if (isAttaching) {
    if (attached?.jobId !== effectiveAttachJobId) return null;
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

  const progressKey = matchesLiveLaunch ? 'launch' : (effectiveAttachJobId ?? 'launch');

  return (
    <SyncProgress
      key={progressKey}
      plan={effectivePlan}
      onComplete={handleComplete}
      onCancel={handleCancel}
      runner={realRunner}
      rerunRunner={retryRunner}
      onJobId={handleJobId}
      onRunningChange={handleRunningChange}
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
