'use client';

import { useCallback, useEffect } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { ArrowRight, RefreshCw } from 'lucide-react';
import { fetchRunningJob, syncHref } from '@/lib/running-job';
import { useJourneyStore } from '@/stores/journey-store';

/** How often the header asks whether a job runs. */
export const RUNNING_POLL_MS = 3000;

/**
 * One job at a time: a launch made while one runs shows that one instead. Returns a function
 * for a launch site to call first; true means it did so, and nothing is to be launched.
 */
export function useShowRunning(): () => boolean {
  const router = useRouter();
  return useCallback(() => {
    const { running, adoptJob } = useJourneyStore.getState();
    if (!running) return false;
    adoptJob(running);
    toast(
      running.job.kind === 'check'
        ? 'A balance check is already running'
        : 'A sync is already running'
    );
    router.push(syncHref(running.job.kind));
    return true;
  }, [router]);
}

/**
 * The header's "a sync is running", on every page but the sync screen itself, with the way back
 * to its progress. It also keeps the store's `running`, which the dashboard reads.
 */
export function RunningSyncBar() {
  const pathname = usePathname();
  const running = useJourneyStore((s) => s.running);

  useEffect(() => {
    let stale = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async (): Promise<void> => {
      try {
        const next = await fetchRunningJob();
        if (!stale) useJourneyStore.getState().setRunning(next);
      } catch {
        // silent-ok: the last answer stays, and the next ask is seconds away.
      }
      if (!stale) timer = setTimeout(() => void ask(), RUNNING_POLL_MS);
    };
    void ask();
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [pathname]); // a page change asks at once

  if (!running || pathname === '/sync') return null;
  const { kind } = running.job;
  return (
    <aside
      aria-label="Running job"
      className="flex items-center justify-center gap-3 border-b border-border bg-info/12 px-6 py-2 text-sm text-[color:var(--info-ink)]"
    >
      <RefreshCw className="size-4 animate-spin" />
      <span role="status" className="font-semibold">
        {kind === 'check' ? 'A balance check is running' : 'A sync is running'}
      </span>
      <Link
        href={syncHref(kind)}
        onClick={() => useJourneyStore.getState().adoptJob(running)}
        className="inline-flex items-center gap-1 font-semibold underline"
      >
        View progress <ArrowRight className="size-4" />
      </Link>
    </aside>
  );
}
