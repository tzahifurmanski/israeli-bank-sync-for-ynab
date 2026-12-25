'use client';

import { useEffect, useState, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { Setup } from '@/components/dashboard/setup';
import { Dashboard } from '@/components/dashboard/dashboard';
import { ConfigFilesDisclosure, ConfigNotice } from '@/components/dashboard/config-notice';
import { NotificationSettings } from '@/components/dashboard/notification-settings';
import { ReviewNotices } from '@/components/review/review-notices';
import { apiFetch, failureText } from '@/lib/api-fetch';
import type { DashAccount } from '@sync/dashboard-view';
import type { ReconcileAllView } from '@/components/dashboard/reconcile-all';
import { loadReconcile } from '@/lib/reconcile-client';
import type { ConfigFileReport, ConfigFileStatus } from '@sync/config-files';
import { planItemFor, type SyncPlanItem } from '@sync/sync-plan';
import { useJourneyStore } from '@/stores/journey-store';
import { useShowRunning } from '@/components/running-sync-bar';

interface DashboardData {
  accounts: DashAccount[];
  plan: SyncPlanItem[];
  budgetName: string;
  /** `config/accounts.json`'s state; `configReason` says why when it is invalid (DECISIONS #122). */
  configStatus?: ConfigFileStatus;
  configReason?: string;
  /** Every live config file's report, accounts first. */
  configFiles?: ConfigFileReport[];
}

/** What the dashboard keeps of `GET /api/reconcile`: the chip data, or why there is none. */
interface ReconcileData {
  chips: ReconcileAllView[];
  /** When the states were read; absent while the read runs or when it failed. */
  readAt?: number;
  /** The first read has not answered yet, so it is not known which accounts need a check. */
  loading?: boolean;
  /** A configuration message (the route's 409), shown instead of chips. */
  error?: string;
}

export default function Home() {
  const router = useRouter();
  const setSyncPlan = useJourneyStore((s) => s.setSyncPlan);
  const syncMonths = useJourneyStore((s) => s.syncMonths);
  const setSyncMonths = useJourneyStore((s) => s.setSyncMonths);
  const [showSetup, setShowSetup] = useState(false);
  const [data, setData] = useState<DashboardData | null>(null);
  const [reconcile, setReconcile] = useState<ReconcileData>({ chips: [], loading: true });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Counts the jobs that ended while this page was open: each makes it read everything again.
  const [ended, setEnded] = useState(0);
  const runningId = useJourneyStore((s) => s.running?.job.jobId);
  const lastRunningId = useRef(runningId);
  useEffect(() => {
    if (lastRunningId.current && !runningId) setEnded((n) => n + 1);
    lastRunningId.current = runningId;
  }, [runningId]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await apiFetch('/api/dashboard');
        if (!res.ok) throw new Error(failureText(res, null, 'Failed to load dashboard'));
        const json = (await res.json()) as DashboardData;
        if (!cancelled) setData(json);
      } catch (err) {
        // silent-ok: nobody is on the page any more when it is cancelled.
        if (!cancelled) setError((err as Error).message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ended]);

  // The balance chips load on their own and never hold the dashboard: a 409 (a broken
  // accounts file) shows its message; any other failure just leaves the chips out.
  const refreshReconcile = useCallback(async (isCancelled: () => boolean = () => false) => {
    const result = await loadReconcile();
    if (isCancelled()) return;
    if (result.ok) {
      setReconcile({
        readAt: Date.now(),
        chips: result.accounts.map((a) => ({
          ...a,
          paymentsToClear: a.check?.paymentsToClear.length ?? 0,
        })),
      });
    } else if (result.message !== null) setReconcile({ chips: [], error: result.message });
    else setReconcile((prev) => ({ ...prev, loading: false }));
  }, []);

  const hasAccounts = Boolean(data?.accounts.length);
  useEffect(() => {
    if (!hasAccounts) return;
    let cancelled = false;
    void refreshReconcile(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [hasAccounts, refreshReconcile, ended]);

  const reviewScope = useCallback(
    (ids: string[]) => router.push(`/review?accounts=${ids.map(encodeURIComponent).join(',')}`),
    [router]
  );

  const showRunning = useShowRunning();

  // Stash the (scoped) sync plan in the journey store, then navigate to /sync,
  // which animates it and routes to /review for accounts with work.
  const startSync = useCallback(
    (plan: SyncPlanItem[], scope: string[]) => {
      if (showRunning()) return;
      setSyncPlan(plan, scope);
      router.push('/sync');
    },
    [router, setSyncPlan, showRunning]
  );

  // A balance check goes through the same /sync screen as a sync, as `?kind=check`: the plan
  // names the accounts, and the worker reads each one's balance instead of importing rows.
  const startCheck = (ids: string[]) => {
    if (!data) return;
    const items = ids.flatMap((id) => {
      const item = planItemFor(data.plan, data.accounts, id);
      return item ? [item] : [];
    });
    if (items.length === 0 || showRunning()) return;
    setSyncPlan(
      items,
      items.map((i) => i.acct)
    );
    router.push('/sync?kind=check');
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-32">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="mx-auto max-w-[1180px] px-7 py-24 text-center">
        <p className="text-lg font-semibold">Couldn’t load the dashboard</p>
        <p className="mt-1 text-sm text-text-secondary">{error}</p>
      </div>
    );
  }

  if (!data || !hasAccounts || showSetup) {
    const accountsReport = data?.configFiles?.find((f) => f.file === 'config/accounts.json');
    return (
      <Setup onBack={hasAccounts ? () => setShowSetup(false) : undefined}>
        {data?.configStatus === 'invalid' && (
          <div role="alert" className="mt-4 space-y-2 break-words text-sm text-text-secondary">
            <p>
              <code>config/accounts.json</code> {data.configReason ?? 'could not be used'}.
            </p>
            <p>{accountsReport?.advice} Then reload this page.</p>
          </div>
        )}
      </Setup>
    );
  }

  return (
    <>
      {/* What the last import or finished review had to say (DECISIONS #134): it navigated here. */}
      <ReviewNotices />
      {data.configFiles && <ConfigNotice files={data.configFiles} />}
      <Dashboard
        accounts={data.accounts}
        budgetName={data.budgetName}
        months={syncMonths}
        onMonthsChange={setSyncMonths}
        onSyncAll={() =>
          startSync(
            data.plan,
            data.plan.map((p) => p.acct)
          )
        }
        onSyncOne={(id) => {
          const item = planItemFor(data.plan, data.accounts, id);
          // Never null in practice (see planItemFor's doc) — guard anyway: /sync bounces home
          // silently on an empty plan.
          if (item) startSync([item], [id]);
        }}
        onCheck={startCheck}
        reconcile={reconcile.chips}
        reconcileLoading={reconcile.loading === true}
        {...(reconcile.readAt !== undefined ? { reconcileReadAt: reconcile.readAt } : {})}
        onReconciled={() => void refreshReconcile()}
        {...(reconcile.error !== undefined ? { reconcileError: reconcile.error } : {})}
        onReview={(id) => reviewScope([id])}
        onReviewAll={(ids) => reviewScope(ids)}
        footer={
          <>
            <NotificationSettings />
            <button
              type="button"
              onClick={() => setShowSetup(true)}
              className="mt-8 text-sm font-semibold text-primary hover:underline"
            >
              Setup
            </button>
            {data.configFiles && <ConfigFilesDisclosure files={data.configFiles} />}
          </>
        }
      />
    </>
  );
}
