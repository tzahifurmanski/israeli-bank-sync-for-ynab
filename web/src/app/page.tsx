'use client';

import { useEffect, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Dashboard } from '@/components/dashboard/dashboard';
import { ConfigFilesDisclosure, ConfigNotice } from '@/components/dashboard/config-notice';
import { ReviewNotices } from '@/components/review/review-notices';
import type { DashAccount } from '@sync/dashboard-view';
import type { ReconcileChipData } from '@/components/reconcile/reconcile-chip';
import type { ConfigFileReport, ConfigFileStatus } from '@sync/config-files';
import { planItemFor, type SyncPlanItem } from '@sync/sync-plan';
import { useJourneyStore } from '@/stores/journey-store';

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
  chips: ReconcileChipData[];
  /** A configuration message (the route's 409), shown instead of chips. */
  error?: string;
}

const RECONCILE_STATES: ReadonlySet<string> = new Set([
  'matches',
  'mismatch',
  'noBalance',
  'stale',
  'notChecked',
]);

/** The chip data in a `GET /api/reconcile` body; an entry of any other shape is dropped. */
function chipsOf(body: unknown): ReconcileChipData[] {
  if (typeof body !== 'object' || body === null || !('accounts' in body)) return [];
  const { accounts } = body;
  if (!Array.isArray(accounts)) return [];
  const chips: ReconcileChipData[] = [];
  for (const entry of accounts as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { ynabAccountId, state, differenceMilli } = entry as Record<string, unknown>;
    if (typeof ynabAccountId !== 'string' || typeof state !== 'string') continue;
    if (!RECONCILE_STATES.has(state)) continue;
    chips.push({
      ynabAccountId,
      state: state as ReconcileChipData['state'],
      differenceMilli: typeof differenceMilli === 'number' ? differenceMilli : null,
    });
  }
  return chips;
}

/** The fallback when the server sent no accounts report (never, from this build's route). */
const ACCOUNTS_MISSING_ADVICE =
  'Copy config/accounts.example.json to config/accounts.json and fill in your YNAB account ids.';

/**
 * The page with no accounts to show (no example-seed fallback). Still a page: its h1 is
 * the state, and the sessions link stays — earlier sessions remain reviewable. It tells a
 * missing `config/accounts.json` from one that cannot be used, and names the file either way.
 */
function NoAccounts({ data }: { data: DashboardData | null }) {
  const accountsReport = data?.configFiles?.find((f) => f.file === 'config/accounts.json');
  const invalid = data?.configStatus === 'invalid';
  return (
    <div className="mx-auto max-w-[720px] px-7 py-24 text-center">
      <h1 className="text-lg font-semibold">
        {invalid ? 'config/accounts.json cannot be used' : 'No accounts configured yet'}
      </h1>
      {invalid ? (
        <div role="alert" className="mt-2 flex flex-col gap-2 text-sm text-text-secondary">
          <p className="break-words">
            <code>config/accounts.json</code> {data?.configReason ?? 'could not be used'}.
          </p>
          <p>{accountsReport?.advice} Then reload this page.</p>
        </div>
      ) : (
        <p className="mt-1 text-sm text-text-secondary">
          <code>config/accounts.json</code> is missing.{' '}
          {accountsReport?.advice ?? ACCOUNTS_MISSING_ADVICE} Then reload this page.
        </p>
      )}
      <p className="mt-4 text-sm">
        <Link href="/sessions" className="font-semibold text-primary hover:underline">
          Sync sessions
        </Link>
      </p>
    </div>
  );
}

export default function Home() {
  const router = useRouter();
  const setSyncPlan = useJourneyStore((s) => s.setSyncPlan);
  const syncMonths = useJourneyStore((s) => s.syncMonths);
  const setSyncMonths = useJourneyStore((s) => s.setSyncMonths);
  const [data, setData] = useState<DashboardData | null>(null);
  const [reconcile, setReconcile] = useState<ReconcileData>({ chips: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/dashboard');
        if (!res.ok) throw new Error(`Failed to load dashboard: ${res.status}`);
        const json = (await res.json()) as DashboardData;
        if (!cancelled) setData(json);
      } catch (err) {
        if (!cancelled) setError((err as Error).message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // The balance chips load on their own and never hold the dashboard: a 409 (a broken
  // accounts file) shows its message; any other failure just leaves the chips out.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/reconcile');
        const body: unknown = await res.json().catch(() => null);
        if (cancelled) return;
        if (res.ok) setReconcile({ chips: chipsOf(body) });
        else if (res.status === 409 && typeof body === 'object' && body !== null) {
          const { error: message } = body as { error?: unknown };
          if (typeof message === 'string' && message !== '') {
            setReconcile({ chips: [], error: message });
          }
        }
      } catch {
        /* no chips */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const reviewScope = useCallback(
    (ids: string[]) => router.push(`/review?accounts=${ids.map(encodeURIComponent).join(',')}`),
    [router]
  );

  // Stash the (scoped) sync plan in the journey store, then navigate to /sync,
  // which animates it and routes to /review for accounts with work.
  const startSync = useCallback(
    (plan: SyncPlanItem[], scope: string[]) => {
      setSyncPlan(plan, scope);
      router.push('/sync');
    },
    [router, setSyncPlan]
  );

  // A balance check goes through the same /sync screen as a sync, as `?kind=check`: the plan
  // names the accounts, and the worker reads each one's balance instead of importing rows.
  const startCheck = (ids: string[]) => {
    if (!data) return;
    const items = ids.flatMap((id) => {
      const item = planItemFor(data.plan, data.accounts, id);
      return item ? [item] : [];
    });
    if (items.length === 0) return;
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

  if (!data || data.accounts.length === 0) return <NoAccounts data={data} />;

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
        {...(reconcile.error !== undefined ? { reconcileError: reconcile.error } : {})}
        onReview={(id) => reviewScope([id])}
        onReviewAll={(ids) => reviewScope(ids)}
        footer={data.configFiles && <ConfigFilesDisclosure files={data.configFiles} />}
      />
    </>
  );
}
