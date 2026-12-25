'use client';

/* ============================================================
   The "watch it happen" screen. Presentational — it renders whatever
   `SyncSnapshot`s the injected `SyncRunner` emits (per-account phase + counts
   + overall %), then shows a "Review N" CTA when done.

   It defaults to `createSimulatedRunner` (timer-driven); the real runner has the SAME interface, so this screen never changes.
   PROVIDERS comes from the shared provider-tile; SyncPlanItem from the pure
   @sync/sync-plan view-model (re-exported here for convenience).
   ============================================================ */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { RefreshCw, RotateCw, Check, ArrowRight, X, Monitor, FileWarning } from 'lucide-react';
import { cn } from '@/lib/utils';
import { PROVIDERS } from '@/components/shared/provider-tile';
import { TokenRefreshDialog } from '@/components/onezero/token-refresh-dialog';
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
import {
  SYNC_STEPS,
  CHECK_STEPS,
  createSimulatedRunner,
  type JobKind,
  type AccountStatus,
  type CancelOutcome,
  type CancelSync,
  type SyncRunner,
  type SyncSnapshot,
} from '@/lib/sync-runner';
import type { SyncPlanItem } from '@sync/sync-plan';
import { INTERACTIVE_PROVIDERS, offersManualRetry, type SyncErrorType } from '@sync/sync-events';
import { ERROR_CODES, type ErrorCode, type ErrorCodeInfo } from '@sync/error-codes';
import { accountFailureCode } from '@sync/failure-code';
import { formatElapsed } from '@sync/sync-timings';
import { useNow } from '@/hooks/use-now';
import { useDemoMode } from '@/lib/demo-context';

export type { SyncPlanItem };

const QUEUED: AccountStatus = { phase: 'queued', stepIdx: -1, fetched: 0 };

/** An account working through its steps: not queued, not waiting for its bank's pause, not finished. */
const isActive = (s: AccountStatus): boolean =>
  s.phase !== 'done' && s.phase !== 'queued' && s.phase !== 'waiting' && s.phase !== 'error';

/** How often the running time and a bank's pause re-read the clock. */
const TICK_MS = 1000;

/**
 * Whole seconds left in an account's pause (DECISIONS #105): counted down to the server's stamp,
 * and never above the pause's length (the screen's clock may have last ticked before the stamp
 * arrived). Without a stamp, the pause's fixed length; with neither, unknown.
 */
function secondsLeft(s: AccountStatus, now: number): number | undefined {
  if (s.waitUntil !== undefined) {
    const left = Math.min(s.waitUntil - now, s.waitMs ?? Infinity);
    return Math.ceil(Math.max(0, left) / 1000);
  }
  return s.waitMs !== undefined ? Math.round(s.waitMs / 1000) : undefined;
}

/** A waiting row's label: the seconds left, then "Starting…" once the pause is over. */
const waitLabel = (left: number | undefined): string =>
  left === undefined ? 'Waiting' : left === 0 ? 'Starting…' : `Waiting ${left} s`;

/** The row's chip text for the types worth naming at a glance; the full message is under it. */
const ERROR_CHIP_LABEL: Partial<Record<SyncErrorType, string>> = {
  tokenExpired: 'OneZero needs a new code',
  blocked: 'Blocked or rate-limited',
  config: 'Configuration error',
  stale: 'Retry out of date',
};

/** One configuration problem to show, with the accounts it stopped (none for a job-level one). */
interface ConfigProblem {
  names: string[];
  message: string;
}

/**
 * The configuration problems on screen (DECISIONS #122): the job's own, which stopped every
 * account, or else each account's, one entry per distinct message (two cards on one rules
 * provider share one), in plan order.
 */
function configProblemsOf(snapshot: SyncSnapshot, plan: SyncPlanItem[]): ConfigProblem[] {
  if (snapshot.jobError?.type === 'config') {
    return [{ names: [], message: snapshot.jobError.message }];
  }
  const byMessage = new Map<string, string[]>();
  snapshot.statuses.forEach((s, i) => {
    if (s.phase !== 'error' || s.errorType !== 'config' || !plan[i]) return;
    const message = s.error ?? 'Configuration error';
    byMessage.set(message, [...(byMessage.get(message) ?? []), plan[i].name]);
  });
  return [...byMessage].map(([message, names]) => ({ names, message }));
}

type HeroMode = 'running' | 'done' | 'failed';

/**
 * The words that differ between a sync and a balance check. The sync's are the screen's own, word
 * for word; a check says what it does (it reads, compares and changes nothing in YNAB).
 */
const COPY = {
  sync: {
    running: 'Syncing',
    starting: 'Starting sync…',
    failed: 'Sync failed',
    configFix: 'The configuration needs a fix',
    couldNotStart: 'Sync could not start',
    noneDone: 'No account synced',
    complete: 'Sync complete',
    many: (n: number) => `Syncing ${n} accounts…`,
    between: 'Syncing…',
    nothingDone: 'Nothing was imported.',
    jobFailed: 'Nothing was synced.',
    configAll: 'Nothing was synced: fix the configuration, then sync again.',
    configSome: 'Fix the configuration for these accounts, then sync them again.',
    cancel: 'Cancel sync',
    stopTitle: 'Stop this sync?',
    stopBody:
      'Accounts still syncing will stop and nothing from them is imported. Accounts that already finished keep their results — you can review them from the dashboard.',
    keep: 'Keep syncing',
    stop: 'Stop sync',
    done: 'Done',
    failedLabel: 'Failed',
    rowFailed: 'Sync failed',
  },
  check: {
    running: 'Checking balances',
    starting: 'Starting balance check…',
    failed: 'Balance check failed',
    configFix: 'The configuration needs a fix',
    couldNotStart: 'Balance check could not start',
    noneDone: 'No account checked',
    complete: 'Check complete',
    many: (n: number) => `Checking ${n} accounts…`,
    between: 'Checking balances…',
    nothingDone: 'Nothing was changed.',
    jobFailed: 'Nothing was checked.',
    configAll: 'Nothing was checked: fix the configuration, then check again.',
    configSome: 'Fix the configuration for these accounts, then check them again.',
    cancel: 'Cancel check',
    stopTitle: 'Stop this check?',
    stopBody:
      'Accounts still being checked will stop. Accounts that already finished keep their results. Nothing is written to YNAB either way.',
    keep: 'Keep checking',
    stop: 'Stop check',
    done: 'Check complete',
    failedLabel: 'Check failed',
    rowFailed: 'Check failed',
  },
} as const satisfies Record<JobKind, unknown>;

/** Everything the hero renders per mode — one table, so a new mode is one row, not seven edits. */
const HERO: Record<
  HeroMode,
  { label: string; icon: ReactNode; tile: string; ink: string; bar: string }
> = {
  running: {
    label: 'Syncing',
    icon: <RefreshCw className="size-7 animate-spin" strokeWidth={2.4} />,
    tile: 'linear-gradient(140deg, var(--color-primary), var(--color-primary-strong))',
    ink: 'var(--color-primary)',
    bar: 'linear-gradient(90deg, var(--color-primary), var(--color-primary-strong))',
  },
  done: {
    label: 'Done',
    icon: <Check className="size-7" strokeWidth={2.4} />,
    tile: 'var(--color-success)',
    ink: 'var(--pos-ink)',
    bar: 'linear-gradient(90deg, var(--color-success), oklch(0.55 0.13 165))',
  },
  failed: {
    label: 'Failed',
    icon: <X className="size-7" strokeWidth={2.4} />,
    tile: 'var(--color-error)',
    ink: 'var(--neg-ink)',
    bar: 'var(--color-error)',
  },
};

/** A retry of missing dates that failed without naming any still lacks the ones it asked for. */
function keepMissingDates(status: AccountStatus, item: SyncPlanItem | undefined): AccountStatus {
  if (status.phase !== 'error' || status.missingWindows?.length || !item?.windows?.length) {
    return status;
  }
  // Out of date: its session moved on, so neither its dates nor its counts stand.
  if (status.errorType === 'stale') return { ...status, matched: 0, neu: 0, pending: 0 };
  return { ...status, missingWindows: item.windows };
}

export function SyncProgress({
  plan,
  onComplete,
  onCancel,
  runner,
  kind = 'sync',
  attachJobId,
  onJob,
  onGone,
}: {
  plan: SyncPlanItem[];
  onComplete: (accountsWithWork: string[]) => void;
  /**
   * The user confirmed "Stop sync": the job's cancel has been sent; leave the screen, and say
   * what `outcome` says once it is known. It never rejects.
   */
  onCancel: (outcome: Promise<CancelOutcome>) => void;
  runner?: SyncRunner | undefined;
  /** A balance check reads each balance and writes nothing; it reviews and imports nothing. */
  kind?: JobKind;
  /** Re-attach the first run to this job instead of starting one. */
  attachJobId?: string | undefined;
  /** A run's job id, with the rows that job runs. */
  onJob?: (jobId: string, rows: SyncPlanItem[]) => void;
  /** The server no longer knows the job to re-attach to. */
  onGone?: () => void;
}) {
  const demo = useDemoMode();
  const isCheck = kind === 'check';
  const copy = COPY[kind];
  const steps = isCheck ? CHECK_STEPS : SYNC_STEPS;
  // Default to the simulated runner; memoize so the effect doesn't restart each render.
  const activeRunner = useMemo(() => runner ?? createSimulatedRunner(), [runner]);
  const [snapshot, setSnapshot] = useState<SyncSnapshot>(() => ({
    statuses: plan.map(() => QUEUED),
    overall: 0,
  }));
  // `onDone` is the runner's completion contract (fires once when all accounts
  // finish) — the single source of truth for "done", not re-derived from statuses.
  const [allDone, setAllDone] = useState(false);
  // The runner's failure contract: set INSTEAD of `allDone` when the job could not
  // start or was lost. Takes precedence over allDone in every branch below, so a stray
  // onDone after onError can never turn a failure into "Sync complete".
  const [failure, setFailure] = useState<string | null>(null);
  // ONE dialog instance for the whole screen — any tokenExpired row's
  // "Refresh token" button opens it (only the real runner ever produces that
  // errorType; the simulated runner has no errors at all).
  const [tokenDialogOpen, setTokenDialogOpen] = useState(false);
  // Plan indices re-run after a token refresh ("Sync again") or a Retry (DECISIONS #154) — null =
  // the first, whole-plan run. A re-run starts a job for ONLY these accounts (re-syncing the
  // rest would mean another bank login each) and folds its snapshots back into
  // their rows, so the other accounts' results stay on screen and in the Review CTA.
  // Each entry keeps its plan item beside its index, so the re-run starts exactly the rows it
  // was built from.
  const [rerun, setRerun] = useState<
    | {
        index: number;
        item: SyncPlanItem;
        saved?: {
          sessionId?: string;
          matched?: number;
          neu?: number;
          pending?: number;
          fetched?: number;
        };
      }[]
    | null
  >(null);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  // The in-flight run's cancel — the same fn the effect cleanup calls, so the "Stop sync"
  // button and the unmount that follows it cancel once (the fn is idempotent).
  const stopRef = useRef<CancelSync | null>(null);

  // Kept in a ref: a new callback each render must not restart the run.
  const callbacks = useRef({ onJob, onGone });
  useEffect(() => {
    callbacks.current = { onJob, onGone };
  });

  useEffect(() => {
    const rows = rerun ? rerun.map((r) => r.item) : plan;
    const stop = activeRunner.start(
      rows,
      {
        onJob: (id) => callbacks.current.onJob?.(id, rows),
        onGone: () => callbacks.current.onGone?.(),
        onProgress: rerun
          ? (sub) =>
              setSnapshot((prev) => {
                const statuses = [...prev.statuses];
                rerun.forEach(({ index, item, saved }, k) => {
                  const next = sub.statuses[k];
                  if (!next) return;
                  const restoreSaved =
                    next.phase === 'error' &&
                    next.errorType !== 'stale' &&
                    next.sessionId === undefined &&
                    saved !== undefined;
                  statuses[index] = {
                    ...keepMissingDates(next, item),
                    ...(restoreSaved
                      ? {
                          ...(saved.sessionId !== undefined ? { sessionId: saved.sessionId } : {}),
                          ...(saved.matched !== undefined ? { matched: saved.matched } : {}),
                          ...(saved.neu !== undefined ? { neu: saved.neu } : {}),
                          ...(saved.pending !== undefined ? { pending: saved.pending } : {}),
                          ...(saved.fetched !== undefined && next.fetched === 0
                            ? { fetched: saved.fetched }
                            : {}),
                        }
                      : {}),
                  };
                });
                // Every account outside the re-run already finished its first run.
                const others = plan.length - rerun.length;
                // The re-run's own snapshot (its start and elapsed time included), with the
                // other accounts' first-run rows put back.
                return {
                  ...sub,
                  statuses,
                  overall: Math.round((others * 100 + sub.overall * rerun.length) / plan.length),
                };
              })
          : (next) =>
              // A run attached to after leaving the screen can be a retry of missing dates.
              setSnapshot({
                ...next,
                statuses: next.statuses.map((status, i) => keepMissingDates(status, plan[i])),
              }),
        onDone: () => setAllDone(true),
        onError: setFailure,
      },
      { jobId: rerun ? undefined : attachJobId }
    );
    stopRef.current = stop;
    return () => void stop(); // React's cleanup: a plain cancel, the job runs on
  }, [activeRunner, plan, rerun, attachJobId]);

  const stopSync = () => {
    // evenBeforeStart: a click before the start POST returned must still cancel that job.
    const outcome = stopRef.current?.({ evenBeforeStart: true }) ?? Promise.resolve('cancelled');
    setCancelDialogOpen(false);
    onCancel(outcome);
  };

  const retryPlanItem = (item: SyncPlanItem, s: AccountStatus): SyncPlanItem => {
    if (!s.missingWindows?.length) return item;
    const sessionId = s.sessionId ?? item.priorSessionId;
    return {
      ...item,
      windows: s.missingWindows,
      ...(sessionId ? { priorSessionId: sessionId } : {}),
    };
  };

  /** The failed rows a predicate picks, each with its plan item (and missing windows if partly synced). */
  const failedRows = (pick: (s: AccountStatus) => boolean) =>
    plan.flatMap((item, index) => {
      const s = snapshot.statuses[index];
      if (s?.phase !== 'error' || !pick(s)) return [];
      return [{ index, item: retryPlanItem(item, s) }];
    });

  /** Start a job for these rows alone; the other rows keep what their last run showed. */
  const rerunRows = (rows: { index: number; item: SyncPlanItem }[]) => {
    if (rows.length === 0) return;
    const withSaved = rows.map((r) => {
      const s = snapshot.statuses[r.index];
      const prevSaved = rerun?.find((prev) => prev.index === r.index)?.saved;
      const hasCounts =
        s !== undefined &&
        (s.sessionId !== undefined ||
          s.matched !== undefined ||
          s.neu !== undefined ||
          s.pending !== undefined);
      const saved = hasCounts
        ? {
            ...(s.sessionId !== undefined ? { sessionId: s.sessionId } : {}),
            ...(s.matched !== undefined ? { matched: s.matched } : {}),
            ...(s.neu !== undefined ? { neu: s.neu } : {}),
            ...(s.pending !== undefined ? { pending: s.pending } : {}),
            fetched: s.fetched,
          }
        : prevSaved;
      return saved ? { ...r, saved } : r;
    });
    setAllDone(false);
    setFailure(null);
    // The last run's start and elapsed time go: the re-run reports its own.
    setSnapshot((prev) => ({
      statuses: prev.statuses.map((s, i) => (rows.some((r) => r.index === i) ? QUEUED : s)),
      overall: prev.overall,
    }));
    setRerun(withSaved);
  };

  const syncExpiredAgain = () => rerunRows(failedRows((s) => s.errorType === 'tokenExpired'));

  // Retry (DECISIONS #154): only once the job is over, since the server runs one at a time, and
  // never after a job-level failure, which a
  // per-account retry cannot fix. A person starts each one; nothing retries on its own.
  const retryOpen = allDone && !failure && !snapshot.jobError;
  const retryable = retryOpen ? failedRows((s) => offersManualRetry(s.errorType)) : [];

  const statuses = snapshot.statuses;
  const overall = snapshot.overall;

  // Prefer real per-account counts from the snapshot; fall back to the
  // plan's seed counts (the simulated runner carries no counts).
  const agg = statuses.reduce(
    (o, s, i) => {
      o.fetched += s.fetched;
      if (s.phase === 'done' || (s.phase === 'error' && Boolean(s.missingWindows?.length))) {
        const seed = plan[i];
        o.matched += s.matched ?? seed?.matched ?? 0;
        o.neu += s.neu ?? seed?.neu ?? 0;
        o.pending += s.pending ?? seed?.pending ?? 0;
      }
      return o;
    },
    { fetched: 0, matched: 0, neu: 0, pending: 0 }
  );
  const reviewTotal = statuses.reduce(
    (sum, s, i) => sum + (s.neu ?? plan[i]?.neu ?? 0) + (s.pending ?? plan[i]?.pending ?? 0),
    0
  );
  // A check has no review: the plan's seeded counts must never send one to Review.
  const accountsWithWork = (isCheck ? [] : plan)
    .filter((p, i) => (statuses[i]?.neu ?? p.neu) + (statuses[i]?.pending ?? p.pending) > 0)
    .map((p) => p.acct);

  // Rows known to be in a session: a failed row's plan counts are only what was expected of it.
  const savedRows = statuses.some(
    (s) => s.sessionId !== undefined && (s.neu ?? 0) + (s.pending ?? 0) > 0
  );

  // Interactive providers open a visible Chromium the user may need to act in —
  // surface a calm heads-up naming them while one is connecting or fetching, and
  // drop it the moment no such account is in those phases.
  const interactiveProviderLabels = [
    ...new Set(
      plan
        .filter((p, i) => {
          const phase = statuses[i]?.phase;
          return (
            INTERACTIVE_PROVIDERS.has(p.provider) && (phase === 'connect' || phase === 'fetch')
          );
        })
        .map((p) => PROVIDERS[p.provider].label)
    ),
  ];

  // Every bank syncs at once (DECISIONS #102), so several accounts can be active together. An
  // account waiting out its bank's pause has not started yet, so it is not active.
  const activeIdx = statuses.findIndex(isActive);
  const activeCount = statuses.filter(isActive).length;
  // The job finished but no account got through (e.g. Isracard refused its login page):
  // that is a failure to the user, not a green "Sync complete" with "Review 0 transactions".
  // Partial failures stay "done" — the per-row chips say which account failed.
  // A job that failed before any account began has no row at all, only its own error.
  const everyAccountFailed =
    allDone &&
    (statuses.length > 0
      ? statuses.every(
          (s) =>
            s.phase === 'error' && (snapshot.jobError !== undefined || !s.missingWindows?.length)
        )
      : snapshot.jobError !== undefined);
  // Once the run is over, a failure the SERVER reported points at the log file it is writing
  // (DECISIONS #125). The server names the file in its job state only while it writes one, and a
  // failure the client saw on its own (no job, lost polls) carries no name, so the screen never
  // guesses. Never the log itself: no route serves it.
  const logFile = snapshot.logFile;
  const showLogHint =
    logFile !== undefined &&
    (allDone || failure !== null) &&
    statuses.some((s) => s.phase === 'error');
  // One derived mode drives every state-dependent piece of the hero — a fourth state is one
  // row in HERO, not seven scattered ternaries. `failure` and an all-failed finish both win
  // over `allDone` by construction.
  const mode: HeroMode = failure || everyAccountFailed ? 'failed' : allDone ? 'done' : 'running';
  const hero = {
    ...HERO[mode],
    label: { running: copy.running, done: copy.done, failed: copy.failedLabel }[mode],
  };
  // The clock behind the running time and every pause's countdown; it stops once the job ends.
  const now = useNow(mode === 'running' ? TICK_MS : null);
  // The banks pausing between two sign-ins (DECISIONS #103), in plan order, once each, with the
  // seconds left in each pause (DECISIONS #105).
  const waitingBanks = [
    ...new Map(
      plan.flatMap((p, i) => {
        const s = statuses[i];
        return s?.phase === 'waiting'
          ? [[PROVIDERS[p.provider].label, secondsLeft(s, now)] as const]
          : [];
      })
    ),
  ];
  // How long this run has been going, from its start (the server's stamp for a real sync).
  const runningMs =
    mode === 'running' && snapshot.startedAt !== undefined
      ? Math.max(0, now - snapshot.startedAt)
      : undefined;
  const configProblems = configProblemsOf(snapshot, plan);
  // A job-level failure that is not a configuration one (credentials not loaded): its own banner.
  const jobFailure =
    snapshot.jobError && snapshot.jobError.type !== 'config' ? snapshot.jobError.message : null;
  let activity: string = copy.starting;
  if (failure) activity = copy.failed;
  else if (snapshot.jobError?.type === 'config') activity = copy.configFix;
  else if (snapshot.jobError) activity = copy.couldNotStart;
  else if (everyAccountFailed) activity = copy.noneDone;
  else if (mode === 'done') activity = copy.complete;
  else if (activeCount > 1) activity = copy.many(activeCount);
  else if (activeIdx >= 0) {
    const active = statuses[activeIdx];
    const account = plan[activeIdx];
    const step = active && steps[active.stepIdx];
    if (step && account) activity = `${step.verb} ${account.name}…`;
  } else if (waitingBanks.length > 0) {
    const labels = waitingBanks.map(([label]) => label).join(' and ');
    const left = waitingBanks[0]?.[1];
    activity =
      waitingBanks.length > 1
        ? `Waiting before the next ${labels} sign-ins…` // each row counts its own pause down
        : left === 0
          ? `Starting the next ${labels} sign-in…`
          : `${waitLabel(left)} before the next ${labels} sign-in…`;
  } else if (statuses.some((s) => s.phase !== 'queued')) {
    activity = copy.between; // between one account's end and the next one's start
  }

  return (
    <div className="mx-auto max-w-[880px] px-7 pb-14 pt-7">
      {/* Hero */}
      <div className="relative mb-[22px] overflow-hidden rounded-2xl border border-border bg-surface p-[30px] shadow-[var(--sh-1)]">
        <div
          className="pointer-events-none absolute inset-0"
          style={{
            background:
              'radial-gradient(520px 200px at 80% -40%, var(--color-primary-soft-2), transparent 70%)',
          }}
        />
        <div className="relative flex items-center gap-4">
          <div
            className={cn(
              'grid size-[58px] shrink-0 place-items-center rounded-[17px] text-white shadow-[var(--sh-brand)]',
              mode === 'running' && 'animate-pulse'
            )}
            style={{ background: hero.tile }}
          >
            {hero.icon}
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="text-xs font-bold uppercase tracking-[0.06em] text-text-muted">
              {hero.label}
            </div>
            <div className="truncate text-xl font-bold tracking-tight">{activity}</div>
            {runningMs !== undefined && (
              <div className="text-xs tabular-nums text-text-muted">
                Running for {formatElapsed(runningMs)}
              </div>
            )}
            {mode !== 'running' && snapshot.elapsedMs !== undefined && (
              <div className="text-xs text-text-muted">
                Finished in {formatElapsed(snapshot.elapsedMs)}
              </div>
            )}
          </div>
          <div className="flex flex-col items-end">
            <span
              className="text-3xl font-extrabold tracking-tight tabular-nums"
              style={{ color: hero.ink }}
            >
              {overall}%
            </span>
            <span className="text-xs text-text-muted">{plan.length} accounts</span>
          </div>
        </div>
        <div className="relative mt-5 h-2 overflow-hidden rounded-full bg-surface-raised">
          <i
            className="block h-full rounded-full transition-[width] duration-500"
            style={{ width: overall + '%', background: hero.bar }}
          />
        </div>
        <div className="relative mt-[18px] flex flex-wrap gap-2.5">
          {!isCheck && (
            <>
              <AggChip label="Fetched" value={agg.fetched} ink="var(--pos-ink)" />
              <AggChip label="Matched" value={agg.matched} ink="var(--color-text-secondary)" />
              <AggChip label="New" value={agg.neu} ink="var(--color-primary)" />
              <AggChip label="To update" value={agg.pending} ink="var(--info-ink)" />
            </>
          )}
        </div>
      </div>

      {failure && (
        <div
          role="alert"
          className="mb-[22px] flex items-start gap-3 rounded-2xl border border-border bg-error/12 px-5 py-4 shadow-[var(--sh-1)]"
        >
          <X
            className="mt-0.5 size-[18px] shrink-0 text-[color:var(--neg-ink)]"
            strokeWidth={2.2}
          />
          <p className="text-sm leading-relaxed text-[color:var(--neg-ink)]">
            <span className="font-semibold">{copy.nothingDone}</span> {failure}
          </p>
        </div>
      )}

      {!failure && jobFailure && (
        <div
          role="alert"
          className="mb-[22px] flex items-start gap-3 rounded-2xl border border-border bg-error/12 px-5 py-4 shadow-[var(--sh-1)]"
        >
          <X
            className="mt-0.5 size-[18px] shrink-0 text-[color:var(--neg-ink)]"
            strokeWidth={2.2}
          />
          <p className="text-sm leading-relaxed text-[color:var(--neg-ink)]">
            <span className="font-semibold">{copy.jobFailed}</span> {jobFailure}
            <NextStep code="JOB_FAILED" jobId={snapshot.jobId} subject="this job" />
          </p>
        </div>
      )}

      {/* Configuration problems (DECISIONS #122): which file, what is wrong, what to do. No
          retry here: a sync fails the same way until the file is fixed. */}
      {!failure && configProblems.length > 0 && (
        <div
          role="alert"
          aria-labelledby="config-problems-title"
          className="mb-[22px] flex items-start gap-3 rounded-2xl border border-warning/30 bg-warning/12 px-5 py-4 shadow-[var(--sh-1)]"
        >
          <FileWarning
            className="mt-0.5 size-[18px] shrink-0 text-[color:var(--warn-ink)]"
            strokeWidth={2.2}
          />
          <div className="min-w-0 text-sm leading-relaxed text-[color:var(--warn-ink)]">
            <p id="config-problems-title" className="font-semibold">
              {snapshot.jobError?.type === 'config' ? copy.configAll : copy.configSome}
            </p>
            <ul className="mt-1.5 flex flex-col gap-1.5 break-words">
              {configProblems.map((p) => (
                <li key={p.message}>
                  {p.names.length > 0 && (
                    <span className="font-semibold">{p.names.join(', ')}: </span>
                  )}
                  {p.message}
                </li>
              ))}
            </ul>
            {snapshot.jobError?.type === 'config' && (
              <NextStep code="JOB_FAILED" jobId={snapshot.jobId} subject="this job" />
            )}
          </div>
        </div>
      )}

      {/* Interactive-browser heads-up (Hapoalim, Isracard, Amex): informational, auto-dismisses.
          The demo bank opens no window, so a demo says what a real sync would do. */}
      {interactiveProviderLabels.length > 0 && (
        <div className="mb-[22px] flex items-start gap-3 rounded-2xl border border-border bg-info/12 px-5 py-4 shadow-[var(--sh-1)]">
          <Monitor
            className="mt-0.5 size-[18px] shrink-0 text-[color:var(--info-ink)]"
            strokeWidth={2.2}
          />
          {demo ? (
            <p className="text-sm leading-relaxed text-[color:var(--info-ink)]">
              <span className="font-semibold">
                A real sync opens a Chromium window for {interactiveProviderLabels.join(' and ')}
              </span>{' '}
              — the demo bank signs in without one, so nothing opens now.
            </p>
          ) : (
            <p className="text-sm leading-relaxed text-[color:var(--info-ink)]">
              <span className="font-semibold">
                A Chromium window will open for {interactiveProviderLabels.join(' and ')}
              </span>{' '}
              — sign in or enter the SMS code there if asked, and tick the &quot;verify you are
              human&quot; box if the bank shows one (check the Dock if you don&apos;t see the
              window). This screen resumes automatically once it&apos;s done.
            </p>
          )}
        </div>
      )}

      {/* Per-account list */}
      <div className="rounded-2xl border border-border bg-surface p-2 shadow-[var(--sh-1)]">
        {plan.map((p, i) => {
          const s = statuses[i] ?? QUEUED;
          // A failure of the whole run is said once, in its banner, not under every row.
          const wholeRun = snapshot.jobError?.message ?? failure;
          const failed = s.phase === 'error' && (wholeRun === null || s.error !== wholeRun);
          return (
            <div key={p.acct} className={cn('px-4 py-3.5', i && 'border-t border-border')}>
              <div className="flex items-center justify-between">
                <div className="flex min-w-0 items-center gap-3">
                  <div
                    className={cn(
                      'mono-tile shrink-0 transition-opacity',
                      PROVIDERS[p.provider].cls,
                      (s.phase === 'queued' || s.phase === 'waiting') && 'opacity-45'
                    )}
                    style={{ width: 42, height: 42, fontSize: 15 }}
                  >
                    {PROVIDERS[p.provider].mono}
                  </div>
                  <div className="min-w-0">
                    <span className="text-[14.5px] font-bold">{p.name}</span>
                    <div className="mt-0.5 flex items-center gap-1.5 text-xs">
                      {steps.map((step, j) => {
                        const done = s.stepIdx > j || s.phase === 'done';
                        const active = s.stepIdx === j && s.phase !== 'done';
                        return (
                          <span
                            key={step.key}
                            className={cn(
                              'flex items-center gap-1',
                              active
                                ? 'font-bold text-primary'
                                : done
                                  ? 'text-text-muted'
                                  : 'text-text-muted/60'
                            )}
                          >
                            {j > 0 && <span className="text-text-muted/50">›</span>}
                            {step.label}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                </div>
                <div className="flex min-w-[150px] items-center justify-end gap-3">
                  {s.phase === 'queued' && <span className="text-sm text-text-muted">Queued</span>}
                  {s.phase === 'waiting' && (
                    <span
                      className="text-sm text-text-secondary"
                      title="The app waits between two sign-ins to one bank, so the bank does not block it"
                    >
                      {waitLabel(secondsLeft(s, now))}
                    </span>
                  )}
                  {isActive(s) && (
                    <span className="flex items-center gap-1.5 text-sm text-text-secondary">
                      {s.fetched > 0 && <span className="font-mono tabular-nums">{s.fetched}</span>}
                      <RefreshCw className="size-4 animate-spin text-primary" />
                    </span>
                  )}
                  {s.phase === 'error' && (
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      {s.missingWindows && s.missingWindows.length > 0 && !isCheck && (
                        <>
                          {(s.neu ?? 0) > 0 && (
                            <span className="rounded-full bg-primary-soft-2 px-2 py-0.5 text-xs font-semibold text-[color:var(--brand-ink)]">
                              {s.neu} new
                            </span>
                          )}
                          {(s.pending ?? 0) > 0 && (
                            <span className="rounded-full bg-info/12 px-2 py-0.5 text-xs font-semibold text-[color:var(--info-ink)]">
                              {s.pending} upd
                            </span>
                          )}
                        </>
                      )}
                      {s.errorType && ERROR_CHIP_LABEL[s.errorType] && (
                        <span className="rounded-full bg-error/12 px-2 py-0.5 text-xs font-semibold text-[color:var(--neg-ink)]">
                          {ERROR_CHIP_LABEL[s.errorType]}
                        </span>
                      )}
                      {s.missingWindows && s.missingWindows.length > 0 && (
                        <span className="rounded-full bg-warning/12 px-2 py-0.5 text-xs font-semibold text-[color:var(--warn-ink)]">
                          Partly synced · missing{' '}
                          {s.missingWindows.map((w) => `${w.start}..${w.end}`).join(', ')}
                        </span>
                      )}
                      <AccountDuration ms={s.durationMs} />
                      <span className="grid size-5 place-items-center rounded-full bg-error text-white">
                        <X className="size-3" strokeWidth={3.2} />
                      </span>
                    </div>
                  )}
                  {s.phase === 'done' && isCheck && (
                    <div className="flex items-center gap-2">
                      <Link
                        href={`/reconcile/${encodeURIComponent(p.acct)}`}
                        className="inline-flex items-center gap-1 rounded-full bg-primary-soft-2 px-2.5 py-0.5 text-xs font-semibold text-[color:var(--brand-ink)] transition hover:brightness-95"
                      >
                        Details <ArrowRight className="size-3" strokeWidth={2.6} />
                      </Link>
                      <AccountDuration ms={s.durationMs} />
                      <span className="grid size-5 place-items-center rounded-full bg-success text-white">
                        <Check className="size-3" strokeWidth={3.2} />
                      </span>
                    </div>
                  )}
                  {s.phase === 'done' &&
                    !isCheck &&
                    (() => {
                      const neu = s.neu ?? p.neu;
                      const pending = s.pending ?? p.pending;
                      return (
                        <div className="flex items-center gap-2">
                          {neu > 0 && (
                            <span className="rounded-full bg-primary-soft-2 px-2 py-0.5 text-xs font-semibold text-[color:var(--brand-ink)]">
                              {neu} new
                            </span>
                          )}
                          {pending > 0 && (
                            <span className="rounded-full bg-info/12 px-2 py-0.5 text-xs font-semibold text-[color:var(--info-ink)]">
                              {pending} upd
                            </span>
                          )}
                          {neu === 0 && pending === 0 && (
                            <span className="rounded-full bg-success/12 px-2 py-0.5 text-xs font-semibold text-[color:var(--pos-ink)]">
                              All matched
                            </span>
                          )}
                          <AccountDuration ms={s.durationMs} />
                          <span className="grid size-5 place-items-center rounded-full bg-success text-white">
                            <Check className="size-3" strokeWidth={3.2} />
                          </span>
                        </div>
                      );
                    })()}
                </div>
              </div>
              {failed && (
                <FailureDetails
                  name={p.name}
                  message={s.error ?? copy.rowFailed}
                  code={accountFailureCode({
                    type: s.errorType,
                    message: s.error ?? '',
                    provider: p.provider,
                  })}
                  jobId={s.jobId}
                >
                  {retryable.some((r) => r.index === i) && (
                    <button
                      onClick={() => rerunRows([{ index: i, item: retryPlanItem(p, s) }])}
                      aria-label={`Retry ${p.name}`}
                      className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-raised px-2.5 py-0.5 text-xs font-semibold text-primary transition hover:bg-primary-soft-2"
                    >
                      <RotateCw className="size-3" strokeWidth={2.6} /> Retry
                    </button>
                  )}
                  {s.errorType === 'stale' && (
                    <Link
                      href="/review"
                      className="rounded-full border border-border bg-surface-raised px-2.5 py-0.5 text-xs font-semibold text-primary transition hover:bg-primary-soft-2"
                    >
                      Open review
                    </Link>
                  )}
                  {s.errorType === 'tokenExpired' && (
                    <button
                      onClick={() => setTokenDialogOpen(true)}
                      className="rounded-full border border-border bg-surface-raised px-2.5 py-0.5 text-xs font-semibold text-primary transition hover:bg-primary-soft-2"
                    >
                      Refresh token
                    </button>
                  )}
                </FailureDetails>
              )}
            </div>
          );
        })}
      </div>

      {showLogHint && (
        <p className="mt-3 text-center text-xs text-text-muted">
          Details are in <code className="font-mono">{logFile}</code> in the app&apos;s folder.
        </p>
      )}

      {/* CTA, with "Retry failed (N)" beside it when more than one row can be retried */}
      <div className="mt-6 flex flex-wrap justify-center gap-3">
        {retryable.length > 1 && (
          <button
            onClick={() => rerunRows(retryable)}
            className="inline-flex h-12 items-center gap-2 rounded-xl border border-border bg-surface px-6 text-[15px] font-semibold text-primary shadow-[var(--sh-1)] transition hover:bg-surface-raised"
          >
            <RotateCw className="size-[18px]" strokeWidth={2.4} /> Retry failed ({retryable.length})
          </button>
        )}
        {/* Rows an earlier run of this screen saved still lead to the review. */}
        {mode === 'failed' && (failure || !savedRows) ? (
          <button
            onClick={() => onComplete([])}
            className="inline-flex h-12 items-center gap-2 rounded-xl border border-border bg-surface px-6 text-[15px] font-semibold text-text-secondary shadow-[var(--sh-1)] transition hover:bg-surface-raised"
          >
            Back to dashboard
          </button>
        ) : mode === 'done' && isCheck ? (
          <button
            onClick={() => onComplete([])}
            className="inline-flex h-12 items-center gap-2 rounded-xl bg-primary px-6 text-[15px] font-semibold text-primary-foreground shadow-[var(--sh-brand)] transition hover:brightness-105"
          >
            Back to dashboard <ArrowRight className="size-[18px]" />
          </button>
        ) : mode !== 'running' ? (
          <button
            onClick={() => onComplete(accountsWithWork)}
            className="inline-flex h-12 items-center gap-2 rounded-xl bg-primary px-6 text-[15px] font-semibold text-primary-foreground shadow-[var(--sh-brand)] transition hover:brightness-105"
          >
            {accountsWithWork.length > 0
              ? `Review ${reviewTotal} transactions`
              : 'Nothing new · back to dashboard'}{' '}
            <ArrowRight className="size-[18px]" />
          </button>
        ) : (
          <div className="flex flex-col items-center gap-3">
            <button
              onClick={() => setCancelDialogOpen(true)}
              className="inline-flex h-11 items-center gap-2 rounded-xl border border-border bg-surface px-5 text-[14.5px] font-semibold text-text-secondary shadow-[var(--sh-1)] transition hover:bg-surface-raised"
            >
              <X className="size-4" strokeWidth={2.4} /> {copy.cancel}
            </button>
            <span className="text-sm text-text-muted">
              {demo
                ? 'Demo data · no bank, no 1Password'
                : 'Fetching securely via 1Password · no credentials stored'}
            </span>
          </div>
        )}
      </div>

      <AlertDialog open={cancelDialogOpen && mode === 'running'} onOpenChange={setCancelDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{copy.stopTitle}</AlertDialogTitle>
            <AlertDialogDescription>{copy.stopBody}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{copy.keep}</AlertDialogCancel>
            <Button variant="destructive" onClick={stopSync}>
              {copy.stop}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <TokenRefreshDialog
        open={tokenDialogOpen}
        onOpenChange={setTokenDialogOpen}
        // Only once the job has finished: the server runs one job at a time, so a re-run
        // before then would attach to the job still running.
        onSyncAgain={allDone && !failure ? syncExpiredAgain : undefined}
      />
    </div>
  );
}

/**
 * A failed account's full message, its next step, and what to quote (DECISIONS #180). A focusable
 * group, so it is reached by keyboard and read under the account's name.
 */
function FailureDetails({
  name,
  message,
  code,
  jobId,
  children,
}: {
  name: string;
  message: string;
  code: ErrorCode;
  jobId: string | undefined;
  /** The row's actions, beside the message. */
  children: ReactNode;
}) {
  return (
    <div
      role="group"
      aria-label={`What went wrong with ${name}`}
      tabIndex={0}
      className="mt-2 flex items-start justify-between gap-3 rounded-xl bg-error/12 px-3 py-2.5 text-sm leading-relaxed text-[color:var(--neg-ink)]"
    >
      <div className="min-w-0 break-words">
        <p>{message}</p>
        <NextStep code={code} jobId={jobId} subject={name} />
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

/** The code's "What to do" line, then the code and the job's reference with a copy control. */
function NextStep({
  code,
  jobId,
  subject,
}: {
  code: ErrorCode;
  jobId: string | undefined;
  subject: string;
}) {
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const info: ErrorCodeInfo = ERROR_CODES[code];
  const quote = jobId ? `${code}, reference ${jobId}` : code;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(quote);
      setCopied('yes');
    } catch {
      // silent-ok: the screen says the copy failed, and the text is there to select.
      setCopied('failed');
    }
  };
  return (
    <span className="mt-1 block">
      {info.todo && (
        <span className="block">
          <span className="font-semibold">What to do:</span> {info.todo}
        </span>
      )}
      <span className="mt-1 flex flex-wrap items-center gap-2 text-xs">
        <code className="break-all font-mono">{quote}</code>
        <button
          type="button"
          onClick={() => void copy()}
          aria-label={`Copy code and reference for ${subject}`}
          className="rounded-full border border-border bg-surface-raised px-2.5 py-0.5 font-semibold text-primary transition hover:bg-primary-soft-2"
        >
          Copy
        </button>
        <span role="status">
          {copied === 'yes' && 'Copied'}
          {copied === 'failed' && 'Copy failed: select the text instead'}
        </span>
      </span>
    </span>
  );
}

/** How long a finished account took (from the worker's timings); nothing when unknown. */
function AccountDuration({ ms }: { ms: number | undefined }) {
  if (ms === undefined) return null;
  return (
    <span className="font-mono text-xs tabular-nums text-text-muted" title="Time this account took">
      {formatElapsed(ms)}
    </span>
  );
}

function AggChip({ label, value, ink }: { label: string; value: number; ink: string }) {
  return (
    <div className="flex items-center gap-2 rounded-full border border-border bg-surface-raised px-3 py-1.5">
      <span className="font-mono text-[15px] font-semibold tabular-nums" style={{ color: ink }}>
        {value}
      </span>
      <span className="text-xs text-text-secondary">{label}</span>
    </div>
  );
}
