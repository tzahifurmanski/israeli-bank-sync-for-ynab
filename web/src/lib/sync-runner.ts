import type { SyncPlanItem } from '@sync/sync-plan';
import type { JobState, SyncErrorType } from '@sync/sync-events';
import type { DateWindow } from '@sync/sync-windows';
import { apiFetch, withReference } from './api-fetch';
import { withTimeout } from './with-timeout';

/* ============================================================
   SyncRunner — the seam between the Sync screen and what drives it.

   The simulated implementation, `createSimulatedRunner`, animates the
   fetch→match→categorize pipeline with a `performance.now()` timer for the right
   feel. The real-events runner (streaming actual per-account
   fetch/match progress) satisfies the SAME `SyncRunner` interface — so the
   <SyncProgress> screen never has to change. The screen is a pure consumer of
   `SyncSnapshot`s; it does not know whether the numbers are simulated or real.
   ============================================================ */

/** The visible pipeline steps, in order. Single source for timing + labels. */
export const SYNC_STEPS = [
  { key: 'connect', label: 'Connecting', verb: 'Connecting to', dur: 0.7 },
  { key: 'fetch', label: 'Fetching', verb: 'Fetching from', dur: 1.2 },
  { key: 'match', label: 'Matching', verb: 'Matching', dur: 0.7 },
  { key: 'categorize', label: 'Categorizing', verb: 'Categorizing', dur: 0.8 },
] as const;

/**
 * The steps a balance check shows: the sync's first three (same keys and indices), with the last
 * one worded as what a check does there. A check never categorizes.
 */
export const CHECK_STEPS = [
  SYNC_STEPS[0],
  SYNC_STEPS[1],
  { key: 'match', label: 'Comparing', verb: 'Comparing', dur: SYNC_STEPS[2].dur },
] as const;

const STEP_TOTAL = SYNC_STEPS.reduce((s, x) => s + x.dur, 0);
const STAGGER = 0.5; // seconds between accounts starting

export type SyncPhase =
  'queued' | 'waiting' | (typeof SYNC_STEPS)[number]['key'] | 'done' | 'error';

export interface AccountStatus {
  /** queued · waiting (its bank's pause before its sign-in) · one of the step keys (active) · done · error */
  phase: SyncPhase;
  /** -1 queued/waiting · 0..SYNC_STEPS.length-1 active step · SYNC_STEPS.length done/error */
  stepIdx: number;
  /** live fetched count (ticks up during the fetch step) */
  fetched: number;
  /** real match results — absent for the simulated runner (falls back to plan). */
  matched?: number;
  neu?: number;
  pending?: number;
  /** per-account failure message — set when phase === 'error'. */
  error?: string;
  /** classified failure reason — set alongside `error` so the UI can offer
      type-specific recovery (e.g. a "Refresh token" CTA for 'tokenExpired'). */
  errorType?: SyncErrorType;
  /** the job that reported `error`, for the user to quote; a re-run's rows carry their own. */
  jobId?: string;
  /** how long the account took, ms — set once it finished (done or error). */
  durationMs?: number;
  /** while `waiting`: how long its bank's pause is, ms. */
  waitMs?: number;
  /** while `waiting`: wall-clock ms when the pause ends (the server's stamp), to count down to. */
  waitUntil?: number;
  /** Date windows that failed when other windows of this account succeeded (partly synced). */
  missingWindows?: DateWindow[];
  /** Session id saved by this account (used on a partial retry to verify the source session). */
  sessionId?: string;
}

export interface SyncSnapshot {
  statuses: AccountStatus[];
  /** overall progress 0..100 for the hero bar + percent */
  overall: number;
  /** how long the whole sync took, ms — set once the job has ended. */
  elapsedMs?: number;
  /**
   * wall-clock ms (`Date.now()`) when the run began, so the screen can show how long it has been
   * running. Real runner: the server's stamp, the same origin as `elapsedMs`; simulated: its start.
   */
  startedAt?: number;
  /**
   * The whole job failed before any account ran (DECISIONS #122): a config file the app cannot
   * use, or credentials that are not loaded. Every planned row is painted from it too.
   */
  jobError?: { type: SyncErrorType; message: string };
  /** The server's job, set with `jobError`: the reference its banner shows. */
  jobId?: string;
  /**
   * The log file the server is writing for this job, relative to the project root: set only
   * from the server's job state, so a failure the client saw on its own (no job, lost polls) or
   * a server that writes no log never points the user at one (DECISIONS #125).
   */
  logFile?: string;
}

export interface SyncRunnerHandlers {
  onProgress: (snapshot: SyncSnapshot) => void;
  /** Fired once, when every account has reached 'done'. */
  onDone: () => void;
  /**
   * Fired once, INSTEAD of `onDone`, when the runner could not start the job or lost it
   * (a failed POST, no server, `POLL_FAILURE_LIMIT` failed status polls in a row). The
   * `onProgress` just before it painted every account as `error` with the same message,
   * so the screen shows a failure — never "Sync complete" over a job that never ran.
   */
  onError: (message: string) => void;
  /**
   * The id of the job this run follows, once the server has given it, so the screen can be left
   * and re-attached. Told even after a cancel(): leaving before the start answered must not
   * lose the job.
   */
  onJob?: (jobId: string) => void;
  /**
   * Fired INSTEAD of the others when a run that attached to an earlier job finds the server no
   * longer knows it. Absent → such a run counts failed polls like any other.
   */
  onGone?: () => void;
}

export interface StartOptions {
  /** Attach to this job and poll it. Nothing is started, so no bank is signed in to. */
  jobId?: string | undefined;
}

export interface CancelOptions {
  /**
   * The user asked to stop the sync (the "Cancel sync" button). Only this cancels the job. A
   * plain cancel — React's effect cleanup: navigating away, a Strict-Mode remount — stops
   * following it and sends nothing. With this set before the start POST returned, the cancel
   * POST is sent once the job id arrives.
   */
  evenBeforeStart?: boolean;
}

/**
 * How a cancel ended: `detached` (a plain cancel: nothing was asked of the server), `cancelled` (the server stopped the job, or nothing was started),
 * `finished` (the job was already over, or this server does not know it) or `failed` (no answer,
 * or an error: the job may still be running).
 */
export type CancelOutcome = 'detached' | 'cancelled' | 'finished' | 'failed';

/**
 * Idempotent: stops emissions and, with `evenBeforeStart` (real runner), asks the server to
 * cancel the job. The promise
 * says how that ended and never rejects; every call gives the first call's outcome.
 */
export type CancelSync = (opts?: CancelOptions) => Promise<CancelOutcome>;

export interface SyncRunner {
  /** Begin driving `plan`; returns an idempotent cancel fn that stops emissions. */
  start(plan: SyncPlanItem[], handlers: SyncRunnerHandlers, options?: StartOptions): CancelSync;
}

/**
 * Compute one account's status at elapsed time `t` (seconds). Pure — extracted
 * from the original in-component logic so it can be unit-tested directly.
 */
export function statusAt(item: SyncPlanItem, index: number, t: number): AccountStatus {
  const local = t - index * STAGGER;
  if (local <= 0) return { phase: 'queued', stepIdx: -1, fetched: 0 };
  let acc = 0;
  for (const [s, step] of SYNC_STEPS.entries()) {
    if (local < acc + step.dur) {
      const within = (local - acc) / step.dur;
      const fetched =
        step.key === 'connect'
          ? 0
          : Math.round(item.fetched * (step.key === 'fetch' ? Math.min(1, within) : 1));
      return { phase: step.key, stepIdx: s, fetched };
    }
    acc += step.dur;
  }
  return { phase: 'done', stepIdx: SYNC_STEPS.length, fetched: item.fetched };
}

/** Side-effects the simulated runner depends on — injectable so it's unit-testable. */
export interface SimulatedRunnerDeps {
  now: () => number; // monotonic milliseconds
  schedule: (cb: () => void, ms: number) => () => void; // returns a cancel fn
  intervalMs: number;
}

const defaultDeps: SimulatedRunnerDeps = {
  now: () => performance.now(),
  schedule: (cb, ms) => {
    const id = setInterval(cb, ms);
    return () => clearInterval(id);
  },
  intervalMs: 33, // NOT rAF — survives background tab throttling
};

/**
 * The default runner: a timer that replays the pipeline feel from the
 * plan's expected counts. Polls at `intervalMs`, derives per-account statuses via
 * `statusAt`, and self-stops shortly after the last account finishes.
 */
export function createSimulatedRunner(overrides: Partial<SimulatedRunnerDeps> = {}): SyncRunner {
  const deps: SimulatedRunnerDeps = { ...defaultDeps, ...overrides };
  return {
    start(plan, { onProgress, onDone }) {
      const endTime = (plan.length - 1) * STAGGER + STEP_TOTAL + 0.4;
      const startedAt = deps.now();
      const wallStartedAt = Date.now(); // the screen's live timer counts from it
      let cancelled = false;
      let doneSignalled = false;
      let stopSchedule = () => {};

      const snapshotAt = (t: number): SyncSnapshot => {
        // Durations from the simulated clock: every account takes the steps' total, and the
        // run has taken `t` once every account is done.
        const statuses = plan.map((item, i): AccountStatus => {
          const status = statusAt(item, i, t);
          return status.phase === 'done' ? { ...status, durationMs: STEP_TOTAL * 1000 } : status;
        });
        const allDone = statuses.length > 0 && statuses.every((s) => s.phase === 'done');
        return {
          statuses,
          overall: endTime > 0 ? Math.min(100, Math.round((t / endTime) * 100)) : 100,
          startedAt: wallStartedAt,
          ...(allDone ? { elapsedMs: t * 1000 } : {}),
        };
      };

      const stop = () => {
        if (cancelled) return;
        cancelled = true;
        stopSchedule();
      };

      const tick = () => {
        if (cancelled) return;
        const t = (deps.now() - startedAt) / 1000;
        const snapshot = snapshotAt(t);
        onProgress(snapshot);
        if (!doneSignalled && snapshot.statuses.every((s) => s.phase === 'done')) {
          doneSignalled = true;
          onDone();
        }
        if (t > endTime + 0.8) stop();
      };

      stopSchedule = deps.schedule(tick, deps.intervalMs);
      onProgress(snapshotAt(0)); // paint "queued" immediately
      return () => {
        stop();
        return Promise.resolve('cancelled'); // a timer: nothing on a server to stop
      };
    },
  };
}

/* ============================================================
   The REAL runner. Same `SyncRunner` interface as the simulated one,
   so <SyncProgress> never changes. It POSTs /api/sync to start a job, polls
   /api/sync/status, maps each JobState into a SyncSnapshot, and POSTs
   /api/sync/cancel on cancel. The SSE-vs-poll choice lives entirely here, behind
   the seam. Failure contract: a failed start or a
   job the runner loses contact with fires `onError` INSTEAD of `onDone`, a 409
   carrying a jobId ATTACHES to the already-running job rather than failing, and
   cancel() never POSTs once the job is known terminal.
   ============================================================ */

/** Map a per-account phase to the breadcrumb step index. */
export function phaseToStepIdx(phase: SyncPhase): number {
  if (phase === 'queued' || phase === 'waiting') return -1;
  if (phase === 'done' || phase === 'error') return SYNC_STEPS.length;
  return SYNC_STEPS.findIndex((s) => s.key === phase);
}

/**
 * Pure: project a server JobState onto the screen's SyncSnapshot, in plan order. A job that
 * failed as a whole (`job.error`) may carry no accounts at all: every planned row it does not
 * carry is painted from that error, never left "queued" (DECISIONS #122).
 */
export function mapJobStateToSnapshot(plan: SyncPlanItem[], job: JobState): SyncSnapshot {
  const byId = new Map(job.accounts.map((a) => [a.accountId, a]));
  const jobError = job.error;
  const statuses: AccountStatus[] = plan.map((p) => {
    const a = byId.get(p.acct);
    if (!a && jobError) {
      return {
        phase: 'error',
        stepIdx: SYNC_STEPS.length,
        fetched: 0,
        error: jobError.message,
        errorType: jobError.type,
        jobId: job.jobId,
      };
    }
    if (!a) return { phase: 'queued', stepIdx: -1, fetched: 0 };
    const status: AccountStatus = {
      phase: a.phase,
      stepIdx: phaseToStepIdx(a.phase),
      fetched: a.fetched,
    };
    if (a.matched !== undefined) status.matched = a.matched;
    if (a.neu !== undefined) status.neu = a.neu;
    if (a.pending !== undefined) status.pending = a.pending;
    if (a.error) {
      status.error = a.error.message;
      status.errorType = a.error.type;
      status.jobId = job.jobId;
    }
    if (a.durationMs !== undefined) status.durationMs = a.durationMs;
    if (a.phase === 'waiting') {
      if (a.waitMs !== undefined) status.waitMs = a.waitMs;
      if (a.waitUntil !== undefined) status.waitUntil = a.waitUntil;
    }
    if (a.missingWindows !== undefined) status.missingWindows = a.missingWindows;
    if (a.sessionId !== undefined) status.sessionId = a.sessionId;
    return status;
  });
  const fraction = (s: AccountStatus): number => {
    if (s.phase === 'done' || s.phase === 'error') return 1;
    if (s.phase === 'queued' || s.phase === 'waiting') return 0;
    return (s.stepIdx + 1) / (SYNC_STEPS.length + 1);
  };
  const overall = statuses.length
    ? Math.round((statuses.reduce((sum, s) => sum + fraction(s), 0) / statuses.length) * 100)
    : 0;
  // The job's request-to-end time, once the server stamped both (sync-jobs.ts `commit`). Its
  // start alone drives the live "Running for" line, so live and final share one origin.
  const ended = job.startedAt !== undefined && job.finishedAt !== undefined;
  return {
    statuses,
    overall,
    ...(job.startedAt !== undefined ? { startedAt: job.startedAt } : {}),
    ...(ended ? { elapsedMs: job.finishedAt! - job.startedAt! } : {}),
    ...(jobError ? { jobId: job.jobId } : {}),
    ...(jobError ? { jobError: { type: jobError.type, message: jobError.message } } : {}),
    ...(job.logFile !== undefined ? { logFile: job.logFile } : {}),
  };
}

export function isJobTerminal(job: JobState): boolean {
  return job.status === 'done' || job.status === 'cancelled' || job.status === 'error';
}

/** Injectable side-effects for the real runner (so it's unit-testable without real HTTP/timers). */
export interface RealRunnerDeps {
  /** Narrower than `typeof fetch` on purpose: the runner only ever passes string URLs. */
  fetcher: (
    input: string,
    init?: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> }
  ) => Promise<Response>;
  pollMs: number;
  schedule: (cb: () => void, ms: number) => () => void;
  /** Months lookback forwarded in the POST /api/sync body; omitted → server default. A check has none. */
  months?: number;
  /** What the job does: a sync (default) or a balance check, which starts at its own route. */
  kind?: JobKind;
  /** Per-request bounds (default the exported constants); a request that outlives its bound is aborted. */
  pollTimeoutMs?: number;
  startTimeoutMs?: number;
  cancelTimeoutMs?: number;
}

const defaultRealDeps: RealRunnerDeps = {
  fetcher: apiFetch,
  pollMs: 1000,
  schedule: (cb, ms) => {
    const id = setTimeout(cb, ms);
    return () => clearTimeout(id);
  },
};

/** What a job does; the same two values as `JobState.kind` (an absent one is a sync). */
export type JobKind = NonNullable<JobState['kind']>;

/** Consecutive failed status polls before the real runner gives up on a job. */
export const POLL_FAILURE_LIMIT = 5;

/**
 * Per-request bounds. `POLL_FAILURE_LIMIT` counts only SETTLED failures, so a connection that
 * never settles would otherwise never reach "Lost contact". A timed-out poll IS a failed poll.
 */
export const STATUS_POLL_TIMEOUT_MS = 15_000;
export const CANCEL_REQUEST_TIMEOUT_MS = 15_000;
/**
 * The start request is allowed longer: while a cancelled sync's worker is still shutting down,
 * `startSyncJob` waits for it before answering (up to `PREVIOUS_WORKER_EXIT_WAIT_MS`, 8 s, in
 * `sync-jobs.ts`), and account/credential resolution comes on top.
 */
export const START_REQUEST_TIMEOUT_MS = 30_000;

/**
 * The real runner: starts a server job, polls its status, and feeds the
 * screen the same SyncSnapshots the simulated runner produces.
 */
export function createRealSyncRunner(overrides: Partial<RealRunnerDeps> = {}): SyncRunner {
  const deps: RealRunnerDeps = { ...defaultRealDeps, ...overrides };
  return {
    start(plan, { onProgress, onDone, onError, onJob, onGone }, options) {
      const attachTo = options?.jobId;
      const kind: JobKind = deps.kind ?? 'sync';
      const startLabel = kind === 'check' ? 'Balance check' : 'Sync';
      let cancelled = false;
      // What the first cancel() came to; set once, by it.
      let cancelling: Promise<CancelOutcome> | null = null;
      // Set by a cancel({ evenBeforeStart }) that landed before the start POST returned: told how
      // that ended once the POST has.
      let settleEarlyCancel: ((outcome: Promise<CancelOutcome> | CancelOutcome) => void) | null =
        null;
      // 'running' until exactly one of onDone ('done' — the server reported a terminal status,
      // nothing left to cancel) or onError ('lost' — the job may still be running) has fired.
      let outcome: 'running' | 'done' | 'lost' = 'running';
      let jobId: string | null = null;
      let pollFailures = 0;
      let seen = false; // a status answer has described the job
      let cancelSchedule = () => {};

      const finish = (): void => {
        if (outcome !== 'running') return;
        outcome = 'done';
        onDone();
      };

      const fail = (message: string): void => {
        // A cancelled runner emits nothing — same rule `poll()` applies to a late response.
        if (cancelled || outcome !== 'running') return;
        outcome = 'lost';
        onProgress({
          statuses: plan.map(() => ({
            phase: 'error',
            stepIdx: SYNC_STEPS.length,
            fetched: 0,
            error: message,
          })),
          overall: 100,
        });
        onError(message);
      };

      const poll = async (): Promise<void> => {
        if (cancelled || outcome !== 'running' || !jobId) return;
        const polledJobId = jobId; // the closure below cannot rely on the narrowing
        let ok = false;
        try {
          let gone = false;
          // The deadline covers the body read too: a response that stalls mid-body is as dead as no response.
          const job = await withTimeout(
            deps.pollTimeoutMs ?? STATUS_POLL_TIMEOUT_MS,
            async (signal): Promise<JobState | null> => {
              const res = await deps.fetcher(
                `/api/sync/status?job=${encodeURIComponent(polledJobId)}`,
                {
                  signal,
                }
              );
              // Only an attach's FIRST answer: a job lost later is "Lost contact" below.
              gone = attachTo !== undefined && !seen && res.status === 404;
              return res.ok ? ((await res.json()) as JobState) : null;
            }
          );
          if (cancelled) return; // a late response after cancel() must emit nothing
          if (gone && onGone) {
            outcome = 'done'; // nothing left to poll or cancel
            onGone();
            return;
          }
          if (job) {
            ok = true;
            seen = true;
            onProgress(mapJobStateToSnapshot(plan, job));
            if (isJobTerminal(job)) {
              finish();
              return;
            }
          }
        } catch {
          /* silent-ok: counted below like any other failed poll (a timeout included) */
        }
        if (cancelled) return;
        pollFailures = ok ? 0 : pollFailures + 1;
        if (pollFailures >= POLL_FAILURE_LIMIT) {
          // A 404 here usually means the server restarted and forgot the job (its registry is
          // in-memory) — polling it at 1 Hz forever tells the user nothing.
          fail(
            `Lost contact with the sync job after ${POLL_FAILURE_LIMIT} failed status checks — it may still be running; check the server terminal`
          );
          return;
        }
        cancelSchedule = deps.schedule(() => void poll(), deps.pollMs);
      };

      const startJob = async (): Promise<void> => {
        let res: Response;
        let body: { jobId?: unknown; error?: unknown; kind?: unknown } | null;
        try {
          ({ res, body } = await withTimeout(
            deps.startTimeoutMs ?? START_REQUEST_TIMEOUT_MS,
            async (signal) => {
              const response = await deps.fetcher(
                kind === 'check' ? '/api/reconcile/check' : '/api/sync',
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  // JSON.stringify drops undefined-valued keys, so an unset months is
                  // simply absent from the wire body (→ server default). A check has no window.
                  body: JSON.stringify({
                    accountIds: plan.map((p) => p.acct),
                    months: kind === 'check' ? undefined : deps.months,
                    windows:
                      kind === 'check'
                        ? undefined
                        : (() => {
                            const entries = plan.flatMap((p) =>
                              p.windows?.length ? [[p.acct, p.windows] as const] : []
                            );
                            return entries.length > 0 ? Object.fromEntries(entries) : undefined;
                          })(),
                    priorSessionIds:
                      kind === 'check'
                        ? undefined
                        : (() => {
                            const entries = plan.flatMap((p) =>
                              p.priorSessionId ? [[p.acct, p.priorSessionId] as const] : []
                            );
                            return entries.length > 0 ? Object.fromEntries(entries) : undefined;
                          })(),
                  }),
                  signal,
                }
              );
              // silent-ok: an answer that is not JSON has no text; the status words it.
              const parsed = (await response.json().catch(() => null)) as {
                jobId?: unknown;
                error?: unknown;
                kind?: unknown;
              } | null;
              return { res: response, body: parsed };
            }
          ));
        } catch {
          // silent-ok: `fail` shows it on the screen.
          settleEarlyCancel?.('failed'); // the server may have started it all the same
          fail(`${startLabel} could not start: the server did not respond`);
          return;
        }
        // 409 + jobId: a job of OUR kind is ALREADY running (a double-click, a Strict-Mode
        // remount, a second tab). ATTACH to it instead of failing — one screen, one job. A job of
        // the other kind is not ours to show: a check never attaches to a sync, nor the reverse.
        // A 409 with no `kind` is a sync's (the field is absent for one).
        const runningKind = body?.kind === 'check' ? 'check' : 'sync';
        if (res.status === 409 && typeof body?.jobId === 'string' && runningKind !== kind) {
          settleEarlyCancel?.('cancelled'); // ours was never started
          fail(
            runningKind === 'check'
              ? 'A balance check is already running'
              : 'A sync is already running'
          );
          return;
        }
        const attachable = res.status === 409 && typeof body?.jobId === 'string';
        if (res.ok || attachable) {
          if (typeof body?.jobId !== 'string') {
            settleEarlyCancel?.('failed');
            fail(`${startLabel} could not start: the server returned no job id`);
            return;
          }
          jobId = body.jobId;
          onJob?.(jobId);
          if (settleEarlyCancel) settleEarlyCancel(sendCancel(jobId));
          else if (!cancelled) void poll();
          return;
        }
        settleEarlyCancel?.(res.status < 500 ? 'cancelled' : 'failed');
        const words = typeof body?.error === 'string' ? body.error : null;
        const text = `${startLabel} could not start (HTTP ${res.status}): ${words ?? 'no details'}`;
        fail(words !== null && res.status < 500 ? text : withReference(text, res));
      };

      // Paint "queued" immediately, then start the job and begin polling.
      onProgress({
        statuses: plan.map(() => ({ phase: 'queued', stepIdx: -1, fetched: 0 })),
        overall: 0,
      });
      const sendCancel = async (id: string): Promise<CancelOutcome> => {
        try {
          return await withTimeout(
            deps.cancelTimeoutMs ?? CANCEL_REQUEST_TIMEOUT_MS,
            async (signal): Promise<CancelOutcome> => {
              const res = await deps.fetcher(`/api/sync/cancel?job=${encodeURIComponent(id)}`, {
                method: 'POST',
                signal,
              });
              if (!res.ok) return 'failed';
              const body = (await res.json()) as { cancelled?: unknown } | null;
              return body?.cancelled === true ? 'cancelled' : 'finished';
            }
          );
        } catch {
          // silent-ok: the screen says that the cancel failed.
          return 'failed';
        }
      };

      if (attachTo === undefined) void startJob();
      else {
        jobId = attachTo;
        void poll();
      }

      return (opts) => {
        if (cancelling) return cancelling;
        cancelled = true;
        cancelSchedule();
        // Leaving the screen: the job runs on.
        if (!opts?.evenBeforeStart) return (cancelling = Promise.resolve('detached'));
        // A terminal job has nothing left to cancel (and the server would refuse anyway —
        // cancelJob guards on status). A job we merely lost contact with may still be
        // running, so the best-effort cancel is still sent for it.
        if (jobId)
          cancelling = outcome === 'done' ? Promise.resolve('finished') : sendCancel(jobId);
        else if (outcome === 'running') {
          cancelling = new Promise((resolve) => {
            settleEarlyCancel = resolve;
          });
        } else cancelling = Promise.resolve('cancelled'); // nothing of ours to stop
        return cancelling;
      };
    },
  };
}
