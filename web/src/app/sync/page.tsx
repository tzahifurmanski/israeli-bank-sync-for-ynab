'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { toast } from 'sonner';
import { SyncProgress } from '@/components/dashboard/sync-progress';
import { createRealSyncRunner, type CancelOutcome, type JobKind } from '@/lib/sync-runner';
import { useJourneyStore } from '@/stores/journey-store';
import { apiFetch, failureText } from '@/lib/api-fetch';
import { fetchRunningJob, planFromJob } from '@/lib/running-job';
import type { JobState } from '@sync/sync-events';
import type { SyncPlanItem } from '@sync/sync-plan';

/** What the dashboard says about a cancel, once the server has answered it. */
function announceCancel(kind: JobKind, outcome: CancelOutcome): void {
  const [name, results] =
    kind === 'check'
      ? ['check', 'keep their results on the dashboard']
      : ['sync', 'are ready to review on the dashboard'];
  switch (outcome) {
    case 'detached':
      return; // nothing was asked of the server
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
 * Leaving this screen never cancels the job. A return attaches to it by id and starts nothing.
 * A direct visit or refresh has no plan (the store is in-memory) → the running job, else home.
 * `?job=<id>` (a notification's click) shows that job, running or over, and starts nothing.
 */
/** What this visit to /sync shows: a launch to start, or (`jobId`) a job to re-attach to. */
interface Visit {
  plan: SyncPlanItem[];
  kind: JobKind;
  jobId?: string;
  months: number;
  launch: number;
}

/**
 * The visit the journey store describes, or null when this page load launched nothing, or
 * follows another job than the one the address names (`linkedId`).
 */
function visitFromStore(urlKind: JobKind, linkedId?: string): Visit | null {
  const { plan, job, launchMonths: months, launch } = useJourneyStore.getState();
  if (linkedId !== undefined && job?.id !== linkedId) return null;
  if (job) return { plan: job.plan, kind: job.kind, jobId: job.id, months, launch };
  if (plan.length > 0) return { plan, kind: urlKind, months, launch };
  return null;
}

/** How long to wait before asking again for a job whose accounts are not resolved yet. */
const RESOLVING_RETRY_MS = 500;

/** The job is no longer on the server: it was restarted, or the job ended long ago. */
function announceGone(): void {
  toast('That sync is no longer available', {
    description: 'Accounts that finished are on the dashboard.',
  });
}

const CANNOT_OPEN = 'Could not open that sync';

/** The job a notification named, or null once the person has been told why it cannot be shown. */
async function openLinkedJob(id: string, isStale: () => boolean): Promise<JobState | null> {
  try {
    const res = await apiFetch(`/api/sync/status?job=${encodeURIComponent(id)}`);
    if (res.ok) return (await res.json()) as JobState;
    if (isStale()) return null;
    if (res.status === 404) {
      announceGone();
      return null;
    }
    // silent-ok: without a readable body, the status and the reference still say what failed.
    const body = (await res.json().catch(() => ({}))) as { error?: unknown };
    if (!isStale()) toast.error(failureText(res, body.error, CANNOT_OPEN));
  } catch {
    // silent-ok: no answer, or none that can be read, and the toast says so.
    if (!isStale()) toast.error(CANNOT_OPEN);
  }
  return null;
}

/** Follow `job` from now on, and describe the visit that shows it. */
function visitJob(job: JobState): Visit {
  const { adoptJob } = useJourneyStore.getState();
  adoptJob({ job, ...(job.months !== undefined ? { months: job.months } : {}) });
  const kind = job.kind ?? 'sync';
  const { launchMonths: months, launch } = useJourneyStore.getState();
  // A job that failed before any account began has no row, and still has its reason to show.
  return { plan: planFromJob(job), kind, jobId: job.jobId, months, launch };
}

function SyncScreen({ linkedId }: { linkedId: string | undefined }) {
  const router = useRouter();
  const urlKind = useSearchParams().get('kind') === 'check' ? 'check' : 'sync';
  // Read once: a later change to the store (the job id arriving, the plan cleared on the way
  // out) must neither recreate the runner nor restart the run.
  const [visit, setVisit] = useState(() => visitFromStore(urlKind, linkedId));
  const [askAgain, setAskAgain] = useState(0);

  // Opened for a job this page does not follow yet.
  useEffect(() => {
    if (visit || linkedId === undefined) return;
    let stale = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void openLinkedJob(linkedId, () => stale).then((job) => {
      if (stale) return;
      if (!job) return router.replace('/');
      const resolving = job.status === 'running' && planFromJob(job).length === 0;
      if (resolving) timer = setTimeout(() => setAskAgain((n) => n + 1), RESOLVING_RETRY_MS);
      else setVisit(visitJob(job));
    });
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [visit, linkedId, askAgain, router]);

  // Nothing launched here (a reload, a direct visit): follow the running job, else go home.
  useEffect(() => {
    if (visit || linkedId !== undefined) return;
    let stale = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void fetchRunningJob()
      // silent-ok: going home is the answer, and the dashboard shows what it cannot read.
      .catch(() => null)
      .then((running) => {
        if (stale) return;
        if (!running) return router.replace('/');
        useJourneyStore.getState().adoptJob(running);
        const adopted = visitFromStore(running.job.kind ?? 'sync');
        if (adopted) setVisit(adopted);
        else timer = setTimeout(() => setAskAgain((n) => n + 1), RESOLVING_RETRY_MS);
      });
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [visit, linkedId, askAgain, router]);

  // Memoize so the SyncProgress effect doesn't restart each render.
  const realRunner = useMemo(
    () =>
      visit && process.env.NEXT_PUBLIC_REAL_SYNC === '1'
        ? createRealSyncRunner({ months: visit.months, kind: visit.kind })
        : undefined,
    [visit]
  );

  if (!visit) return null;
  const { plan, kind, launch } = visit;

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
    // Or a launch made before the next ask would be shown the job just cancelled.
    useJourneyStore.getState().setRunning(null);
    void outcome.then((how) => announceCancel(kind, how));
  };

  return (
    <SyncProgress
      plan={plan}
      attachJobId={visit.jobId}
      onJob={(id, rows) => useJourneyStore.getState().setJob(launch, { id, kind, plan: rows })}
      onGone={() => {
        useJourneyStore.getState().clearSync();
        router.replace('/');
        announceGone();
      }}
      onComplete={handleComplete}
      onCancel={handleCancel}
      runner={realRunner}
      kind={kind}
    />
  );
}

/** Another job in the address is another visit. Leaving the last one cancels nothing. */
function LinkedSyncScreen() {
  const linkedId = useSearchParams().get('job')?.trim() ?? '';
  return <SyncScreen key={linkedId} linkedId={linkedId === '' ? undefined : linkedId} />;
}

export default function SyncPage() {
  // useSearchParams() must sit under a Suspense boundary in the app router.
  return (
    <Suspense fallback={null}>
      <LinkedSyncScreen />
    </Suspense>
  );
}
