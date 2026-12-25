/**
 * Server-side job registry for the real bank-sync pipeline.
 *
 * `POST /api/sync` starts a job here: it resolves account ids → full mappings,
 * spawns `scripts/sync-cli.ts` as a DETACHED child (the leader of its own process
 * group, so one kill reaches the worker and everything in its group — but not its
 * Chromium, see rule 11), feeds it a JobSpec on stdin, and folds the child's NDJSON
 * `SyncEvent`s into an in-memory `JobState` via the pure `applyEvent` reducer.
 * `/api/sync/status` polls the state; `/api/sync/cancel` group-kills the child.
 *
 * In-memory is intentional for this single-user local tool — a job is alive only
 * while the dev server process is. (A status file under `data/` is the refresh-
 * robust upgrade if ever needed.)
 *
 * CREDENTIALS (standalone PR1): the child never touches `op` — this module reads
 * the already-loaded in-memory credential bundle (`./credentials.ts`, populated by
 * the one 1Password read at server boot) and threads exactly what the job's accounts
 * need to the child via the JobSpec's `credentials` field on stdin. If the bundle
 * isn't ready (or a needed item is missing from it), `startSyncJob` fails fast —
 * no spawn — via `buildJobCredentials`/the catch block below.
 *
 * ENVIRONMENT (DECISIONS #130): the child gets an allow-list (`workerEnv`, `@sync/worker-env`),
 * never this server's whole environment: whatever else is set in the shell that started the app
 * (a cloud key, a service-account token) stays out of the scraper code and the browser.
 *
 * LIFECYCLE: the rules below keep the registry honest.
 * One invariant ties them together — AT MOST ONE LIVE CHILD, EVER.
 *  1. ONE JOB AT A TIME — `startSyncJob` throws `SyncAlreadyRunningError` while
 *     any job is `running`. The slot is RESERVED SYNCHRONOUSLY, before the first
 *     `await` (config/credential I/O) and before spawn — a check-then-act split
 *     across an await left a window in which two requests racing through account
 *     resolution both passed the check and both spawned; the reservation is
 *     released if resolution itself throws. Without this rule at all, a
 *     double-click / React Strict-Mode remount / second browser tab puts two
 *     scrapers on the same bank at once (an Isracard IP block from that lasts
 *     DAYS).
 *  2. EXPLICIT PHASES — an entry is PRE-SPAWN from the reservation until its start has
 *     spawned or given up, then has a CHILD that is `closed` only on the child's `close`
 *     (or a spawn that failed with no pid). A terminal job can still own a live child, so
 *     "terminal" never means "nothing running".
 *  3. `cancelJob` IS STATUS-GUARDED — a no-op (returns false, signals nothing,
 *     arms no timer) on an unknown or already-terminal job, so a stale/possibly
 *     recycled pid never gets signalled and a finished job's UI state never
 *     regresses. A real cancel folds a synthetic `cancelled` event through the
 *     SAME `applyEvent` reducer every other transition goes through (the
 *     per-account fold), never a hand-rolled `{ ...state, status: 'cancelled' }`.
 *     On a start that has no child yet it sets `cancelRequested`, which the start
 *     re-checks after each `await`: it then never takes OneZero tokens and never spawns.
 *  4. THE WAIT — before a spawn, a start waits (bounded by `PREVIOUS_WORKER_EXIT_WAIT_MS`)
 *     for every OTHER entry that could still produce or own a child: its pre-spawn phase must
 *     end, then its child must close, re-evaluated until clear. A finished job's leftover
 *     child is group-killed there. If one will not close, the start fails instead of spawning.
 *  5. LINGER KILL — a job that turns terminal by its events while its child is alive gets
 *     `TERMINAL_CHILD_LINGER_MS` to exit, then its process group is killed.
 *  6. TTL PRUNE — a terminal job is dropped from the registry `JOB_TTL_MS` after
 *     it went terminal (checked opportunistically on the next `startSyncJob`,
 *     not on a timer — this is a request-driven local tool, not a server with a
 *     background scheduler). A running job is never pruned, however old, and neither is
 *     any entry whose child is still alive (that would orphan the process).
 *  7. EXIT HOOK — the first job that reaches spawn registers a `process.on('exit', …)`
 *     hook (once, via a `globalThis` flag) that SIGTERMs the process group of every entry
 *     with a live child, whatever its status, and reaps that worker's children (rule 11), so
 *     a clean server shutdown doesn't leave a detached worker or its Chromium running with
 *     credentials in memory.
 *  8. NO-PROGRESS WATCHDOG — a worker that writes no stdout event line for
 *     `WORKER_SILENCE_LIMIT_MS` is group-killed and its job folded to `error`. stderr does
 *     not count (a hung scraper can write noise forever); the timer is cleared on `close`.
 *  9. ONEZERO TOKEN GIVE-BACK — a OneZero token is single-use, taken before the spawn. It is
 *     handed back when no worker reached a login: a spawn that failed with no pid, a throw
 *     before the spawn succeeded, or a child that closed having written nothing to stdout, or
 *     nothing but `job-error` lines (a rules file it cannot use, written before any login;
 *     DECISIONS #122). Never once any other stdout arrived (the worker may have logged in).
 * 10. A THROW AFTER THE SPAWN keeps the entry, group-kills the child and reports a failed job
 *     rather than deleting the entry and orphaning a live worker.
 * 11. THE WORKER'S CHILDREN (DECISIONS #84) — Chromium is NOT in the worker's group: Puppeteer
 *     launches it detached too (`@puppeteer/browsers` defaults `detached` to true on POSIX and
 *     nothing above it overrides that), so it leads a group of its own. Inside the worker,
 *     Puppeteer's own handlers close it (SIGTERM, or the worker's `'exit'`); a SIGKILLed or
 *     crashed worker runs none of them. So the worker reports each process it spawns
 *     (`child-spawned`/`child-exited` lines, `reportSpawnedChildren` in worker-lifecycle.ts),
 *     which never reach the reducer, and `markClosed` SIGKILLs the group of every child still
 *     reported running — before it lets a waiting start spawn the next worker. A Chromium the
 *     worker closed itself was reported exited and is never signalled. A pid is stored only if
 *     `isReapableChildPid` accepts it (`kill(-1)` would hit every process the user owns).
 * 12. THE BROWSER PROFILES (DECISIONS #86) — Puppeteer gives each Chromium a temporary profile
 *     (cookies included) and only its handlers inside the worker delete it, so a SIGKILLed or
 *     crashed worker leaves it on disk. Each spawn gets a private directory of its own
 *     (`mkdtemp` in the OS temp directory, mode 0700), passed as `PUPPETEER_TMP_DIR`, which is
 *     where Puppeteer then creates those profiles. `markClosed` removes it, after the reap above,
 *     and so do the exit hook and a start that fails before it has a child.
 *
 * Every `process.kill(-pid, …)` aimed at the WORKER's group is guarded by the entry's `closed`
 * flag (a closed child's pid may be recycled). The children's groups are signalled once, at
 * close or from the exit hook, and only for pids reported running. stdout and
 * stderr are decoded with a `StringDecoder` (a multi-byte character can straddle chunks).
 *
 * The child's stdin also carries an `'error'` listener: writing the
 * JobSpec can fail with EPIPE if the child died before reading it, and with no
 * listener Node re-throws that as an uncaught exception and takes the whole
 * Next server down.
 */

import { spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import { StringDecoder } from 'string_decoder';
import path from 'path';
import { getCodeRoot, getProjectRoot } from './project-root';
import { loadSyncAccounts } from './accounts-config';
import { getYnabToken, getBankCredentialsMap } from './credentials';
import { getBudgetId } from './budget-id';
import { envInt } from './env';
import { SYNC_MONTHS_MAX, SYNC_MONTHS_MIN } from './sync-months';
import {
  oneZeroTokenState,
  markOneZeroTokenFresh,
  takeOneZeroToken,
  type OneZeroTokenUse,
} from './onezero-token-freshness';
import { ONEZERO_TOKEN_FIELD } from './onezero-credentials';
import {
  resolveCredentialItemName,
  type ProviderType,
} from '../../../mcp-servers/israeli-banks/src/types.js';
import { initJobState, applyEvent } from '@sync/job-state';
import {
  buildSetupFailureEvents,
  collectJobSecretValues,
  INTERACTIVE_PROVIDERS,
  isWorkerChildReport,
  jobErrorEvent,
} from '@sync/sync-events';
import { accountFailureCode } from '@sync/failure-code';
import { maxMonthsForProvider, syncLookbackStart, type DateWindow } from '@sync/sync-windows';
import { TIMINGS_DIR } from '@sync/sync-timings';
import { CHECKS_DIR } from '@sync/reconcile-check-io';
import { closeSupersededSessionsFor, listSessions } from './session-store';
import { hasWaitingRows } from './waiting-rows';
import { dispatchSyncNotifications } from './notifications';
import type { JobKind } from './sync-runner';
import type {
  JobState,
  SyncEvent,
  SyncErrorType,
  JobCredentials,
  JobSpec,
} from '@sync/sync-events';
import { describeError, redact, registerSecretValues } from '@sync/redact';
import { workerCommand } from '@sync/worker-command';
import { workerEnv } from '@sync/worker-env';
import {
  activeLogFile,
  logEvent,
  logEventAtExit,
  logWorkerOutput,
  type EventFields,
} from '@sync/log-file';
import type { LogEventName } from '@sync/log-events';
import {
  childOf,
  currentTrace,
  formatTraceparent,
  newTrace,
  runWithTrace,
  type TraceContext,
} from '@sync/trace-context';
import { LOG_FILE_RELATIVE_PATH } from '@sync/log-path';
import {
  isOneZeroClientCertError,
  oneZeroClientPemModeWarning,
  pinOneZeroClientPemPath,
} from '@sync/onezero-client-pem';
import { prepareOneZeroClientCert } from './onezero-client-cert';
import { requireYnabAcknowledged } from './ynab-acknowledgement';
import { ACCOUNTS_CONFIG_LOCK, sharedWriteLock } from './write-lock';

interface JobEntry {
  state: JobState;
  /**
   * The job as a step of the request that started it. Everything about the job is logged in it,
   * whichever request or timer notices (`logJob`), and the worker continues it.
   */
  readonly trace: TraceContext;
  child: ChildProcess | null;
  /** The SIGKILL grace after a SIGTERM; `undefined` once it fired or was cleared. */
  killTimer?: NodeJS.Timeout | undefined;
  /** True once the child has CLOSED (stdio drained), or never started (a spawn that failed with no pid). */
  closed: boolean;
  /** Resolves when `closed` flips; a later start waits on it so two workers never overlap. */
  whenClosed: Promise<void>;
  markClosed: () => void;
  /** The no-progress watchdog; re-armed by every stdout event line (never by stderr). */
  watchdog?: NodeJS.Timeout | undefined;
  /** Armed when the job turns terminal while its child is still alive; kills a child that will not exit. */
  lingerTimer?: NodeJS.Timeout | undefined;
  /**
   * True from the moment the slot is reserved until the start either spawned or gave up. A
   * later start waits for it to end before judging whether a child could still appear.
   */
  preSpawn: boolean;
  preSpawnDone: Promise<void>;
  endPreSpawn: () => void;
  /** A cancel arrived before any child existed: the start must not spawn. */
  cancelRequested: boolean;
  /** Settles when `cancelRequested` flips, so a start blocked in its wait notices at once. */
  cancelSignal: Promise<void>;
  requestCancel: () => void;
  /** `Date.now()` the first time the job left `running` — the TTL clock for `pruneJobs`. */
  terminalAt?: number;
  /** Pids the worker reported spawned and not yet exited (rule 11), each a group leader. */
  workerChildren: Set<number>;
  /** This worker's `PUPPETEER_TMP_DIR` (rule 12), until it is removed (then `undefined`). */
  browserTmpDir?: string | undefined;
  /** `Date.now()` when the start reserved the slot: the job's `startedAt`, and the JobSpec's `requestedAt`. */
  startedAt: number;
  /** A sync's lookback in months, so a screen that re-attaches can retry with the same window. */
  months?: number;
}

// Back the registry with globalThis: in Next.js dev, separate route segments
// (`/api/sync` vs `/api/sync/status`) can load distinct instances of this module,
// so a plain module-level Map would not be shared — the status route would never
// see a job started by the POST route. A globalThis singleton survives that.
// The exit-hook flag rides the same globalThis object for the same reason —
// `ensureExitHook` must register the hook exactly once per server process, not
// once per route-bundle instance of this module.
const globalForJobs = globalThis as typeof globalThis & {
  __syncJobs?: Map<string, JobEntry>;
  __syncJobsExitHook?: boolean;
};
const jobs: Map<string, JobEntry> = (globalForJobs.__syncJobs ??= new Map<string, JobEntry>());

/** A terminal job is dropped from the registry this long after it ended (checked on the next start). */
export const JOB_TTL_MS = 10 * 60_000;

/** SIGTERM → SIGKILL grace for a worker's process group (cancel and the watchdog share it). */
export const KILL_GRACE_MS = 5000;

/**
 * How long a start waits for a previous worker that has not closed yet: the kill grace above
 * plus a margin for the process to be reaped and its stdio to drain.
 */
export const PREVIOUS_WORKER_EXIT_WAIT_MS = KILL_GRACE_MS + 3000;

/** A job that went terminal by its events while its child is alive gets this long to exit before a group kill. */
export const TERMINAL_CHILD_LINGER_MS = 30_000;

/**
 * How long a running worker may produce NO stdout event line before it is stopped. Only
 * stdout resets the watchdog: a hung scraper can keep writing Chromium/Puppeteer noise to
 * stderr indefinitely, and that must not keep it alive. The bound below was derived from
 * stdout silence anyway. The longest legitimate silence is a stagger pause plus the next fetch window:
 * `MAX_STAGGER_MS` (10 min — `SYNC_STAGGER_MS`'s cap, and the worker emits nothing while it
 * sleeps) followed by an interactive login's 10-minute scrape timeout
 * (`INTERACTIVE_TIMEOUT_MS` in `src/sync/sync-cli-core.ts`; the next `counts` event only comes
 * after the window). 2 × 20 minutes = 40.
 */
export const WORKER_SILENCE_LIMIT_MS = 2 * (10 * 60_000 + 10 * 60_000);

/**
 * A stdout line longer than this many CHARACTERS (UTF-16 code units — it is compared with
 * `string.length`, not a byte count) is dropped instead of buffered without limit.
 */
export const STDOUT_LINE_CAP_CHARS = 1024 * 1024;

/** Per job, how many log lines EACH of malformed-line and reducer-failure gets (a broken worker must not flood the terminal, and one kind must not hide the other). */
export const DIAGNOSTIC_LOG_LIMIT_PER_JOB = 5;

/**
 * How many reported children a job keeps (rule 11). A worker runs one Chromium at a time; the
 * cap stops a stream of reports from turning the close-time reap into a sweep of the pid space.
 */
export const MAX_WORKER_CHILDREN = 16;

/** Upper bound for SYNC_STAGGER_MS: a same-provider pause longer than this is a typo, not a policy. */
export const MAX_STAGGER_MS = 10 * 60_000;

/**
 * Thrown by `startSyncJob` while another job is still `running` — the one-job-at-a-time
 * rule. `POST /api/sync` renders it as 409 `{ error, jobId }` and the real runner
 * ATTACHES to `jobId` instead of failing — so a double-click, a Strict-Mode remount or a
 * second tab follows the ONE job and can never put two scrapers on the same bank (an
 * Isracard IP block lasts days).
 */
export class SyncAlreadyRunningError extends Error {
  /** `kind` is the RUNNING job's, so the screen attaches to it as what it is. */
  constructor(
    readonly jobId: string,
    readonly kind: 'sync' | 'check' = 'sync'
  ) {
    super('A sync is already running');
    this.name = 'SyncAlreadyRunningError';
  }
}

/** Log something about a job: in the job's own trace, with its id. */
function logJob<E extends LogEventName>(
  entry: JobEntry,
  event: E,
  fields: EventFields<E>,
  log: typeof logEvent = logEvent
): void {
  runWithTrace(entry.trace, () => log(event, { ...fields, jobId: entry.state.jobId }));
}

/**
 * The ONE way an entry's state changes — stamps `terminalAt` the first time the job leaves
 * `running`. Being the one way, it is also where the log file learns what happened to the job
 * (DECISIONS #125): each account that has just failed, and the job's end.
 */
function commit(entry: JobEntry, next: JobState): void {
  const previous = entry.state;
  entry.state = next;
  logTransitions(entry, previous, entry.terminalAt === undefined);
  dispatchSyncNotifications(previous, next);
  if (next.status === 'running') return;
  entry.terminalAt ??= Date.now();
  armLinger(entry);
}

/**
 * Log what a state change means for a person diagnosing a failed sync later: a job that has just
 * failed as a whole, an account that has just failed (its id, provider, error type and the
 * already-redacted message the screen shows), and the job's end once. Never an account name, a
 * row or an amount.
 */
function logTransitions(entry: JobEntry, previous: JobState, firstEnd: boolean): void {
  const next = entry.state;
  const before = new Map(previous.accounts.map((a) => [a.accountId, a.phase]));
  for (const account of next.accounts) {
    if (account.phase !== 'error' || before.get(account.accountId) === 'error') continue;
    const error = account.error;
    logJob(entry, 'job.account_failed', {
      msg:
        `[sync] account ${account.accountId} (${account.provider}) failed` +
        (error ? ` [${error.type}]: ${error.message}` : ''),
      // The code the sync screen shows under this account (DECISIONS #180).
      code: error
        ? accountFailureCode({ ...error, provider: account.provider })
        : 'JOB_ACCOUNT_FAILED',
      accountId: account.accountId,
      provider: account.provider,
      attrs: { errorType: error?.type },
    });
  }
  if (next.status === 'running' || !firstEnd) return;
  const failed = next.accounts.filter((a) => a.phase === 'error').length;
  const synced = next.accounts.filter((a) => a.phase === 'done').length;
  const attrs = { kind: next.kind ?? 'sync', synced, failed };
  const counts = `${synced} account(s) synced, ${failed} failed`;
  if (next.status === 'error') {
    // Failed as a whole (a config file it cannot use, no credentials; DECISIONS #122), or its
    // worker never reported the end.
    const { error } = next;
    logJob(entry, 'job.failed', {
      msg: error
        ? `[sync] job failed [${error.type}]: ${error.message}`
        : `[sync] job failed: ${counts}`,
      code: 'JOB_FAILED',
      attrs: { ...attrs, errorType: error?.type },
    });
  } else {
    logJob(entry, next.status === 'cancelled' ? 'job.cancelled' : 'job.completed', {
      msg: `[sync] job ${next.status}: ${counts}`,
      attrs,
    });
  }
}

/**
 * A job that went terminal by its events can still own a live child (a Chromium that will
 * not exit). Give it `lingerMs`, then group-kill it, so a finished job never holds the slot
 * hostage. Cleared by `markClosed`.
 */
function armLinger(entry: JobEntry): void {
  if (entry.lingerTimer || !hasLiveChild(entry)) return;
  entry.lingerTimer = setTimeout(() => {
    entry.lingerTimer = undefined;
    if (hasLiveChild(entry)) killJobGroup(entry);
  }, lingerMs);
}

/** A promise with its resolver held outside: settles once, whenever `resolve` is first called. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * The ONE place an entry's three timers (SIGKILL grace, no-progress watchdog, linger kill) are
 * cleared. Safe at every call site: once the entry is closed or dropped, none of the three has
 * anything left to do (the SIGKILL callback already returns early when `closed`).
 */
function clearEntryTimers(entry: JobEntry): void {
  if (entry.killTimer) clearTimeout(entry.killTimer);
  entry.killTimer = undefined;
  if (entry.watchdog) clearTimeout(entry.watchdog);
  entry.watchdog = undefined;
  if (entry.lingerTimer) clearTimeout(entry.lingerTimer);
  entry.lingerTimer = undefined;
}

/** A fresh registry entry: no child yet, so nothing to wait for until `markClosed` is pending on a real spawn. */
function newJobEntry(state: JobState): JobEntry {
  const closedSignal = deferred();
  const preSpawnSignal = deferred();
  const cancelRequestedSignal = deferred();
  const request = currentTrace();
  const entry: JobEntry = {
    state,
    trace: request ? childOf(request) : newTrace(),
    startedAt: Date.now(),
    child: null,
    closed: true, // nothing spawned yet; flipped to false the moment a child exists
    whenClosed: closedSignal.promise,
    markClosed: () => {
      entry.closed = true;
      releaseWorkerLeftovers(entry); // rules 11-12: before the resolve below lets a start spawn
      clearEntryTimers(entry);
      closedSignal.resolve();
    },
    preSpawn: true,
    preSpawnDone: preSpawnSignal.promise,
    endPreSpawn: () => {
      entry.preSpawn = false;
      preSpawnSignal.resolve();
    },
    cancelRequested: false,
    cancelSignal: cancelRequestedSignal.promise,
    requestCancel: () => {
      entry.cancelRequested = true;
      cancelRequestedSignal.resolve();
    },
    workerChildren: new Set<number>(),
  };
  return entry;
}

/** True while this entry's child exists and has not closed. */
function hasLiveChild(entry: JobEntry): boolean {
  return entry.child !== null && !entry.closed;
}

function findRunningJob(): JobEntry | undefined {
  for (const entry of jobs.values()) {
    if (entry.state.status === 'running') return entry;
  }
  return undefined;
}

/**
 * The kind of the job running now (a sync or a balance check), or null when none runs. Prunes
 * first, as a start does, so an aged-out entry cannot look running. A reconcile commit asks it:
 * it must not write YNAB rows while a worker reads or writes them.
 */
export function runningJobKind(): JobKind | null {
  pruneJobs();
  const running = findRunningJob();
  return running ? (running.state.kind ?? 'sync') : null;
}

/** Drop every job that has been terminal for `JOB_TTL_MS` or longer. A running job is never touched.
 * Exported as a seam (a health route, or a direct `pruneJobs(now)` test); production calls it only
 * from `startSyncJob`. */
export function pruneJobs(now = Date.now()): void {
  for (const [jobId, entry] of jobs) {
    // Never drop an entry whose child is alive: it would orphan the process, and the next
    // start could not see it. The linger kill and the close handler end it, then it ages out.
    if (hasLiveChild(entry)) continue;
    if (entry.terminalAt !== undefined && now - entry.terminalAt >= JOB_TTL_MS) {
      clearEntryTimers(entry);
      jobs.delete(jobId);
    }
  }
}

/**
 * SIGTERM the process group of every job that still has a live child, whatever its status (a
 * finished job's child can outlive its events), and reap its children (rule 11). Registered
 * once as the server's `'exit'` hook so a clean shutdown (`process.exit`, or the event loop
 * draining) does not leave a detached worker or its Chromium running with credentials in memory.
 * Best-effort and synchronous by necessity ('exit' listeners cannot await): a parent
 * killed by an unhandled signal never runs it.
 */
export function killRunningJobs(): void {
  for (const entry of jobs.values()) {
    const pid = entry.child?.pid;
    if (!hasLiveChild(entry) || !pid) continue;
    signalGroup(entry, 'worker', pid, 'SIGTERM', logEventAtExit);
    releaseWorkerLeftovers(entry, logEventAtExit); // rules 11-12: this server will not see the worker close
  }
}

function ensureExitHook(): void {
  if (globalForJobs.__syncJobsExitHook) return;
  globalForJobs.__syncJobsExitHook = true;
  process.on('exit', killRunningJobs);
}

/** Seam values for the lifecycle timers; the setter exists for tests only (see `pruneJobs(now)`). */
let previousWorkerWaitMs = PREVIOUS_WORKER_EXIT_WAIT_MS;
let workerSilenceLimitMs = WORKER_SILENCE_LIMIT_MS;
let lingerMs = TERMINAL_CHILD_LINGER_MS;

/** Test-only: shorten the lifecycle bounds so a real-timer test finishes quickly. */
export function __setLifecycleTimingsForTests(timings: {
  previousWorkerWaitMs?: number;
  workerSilenceLimitMs?: number;
  lingerMs?: number;
}): void {
  if (timings.previousWorkerWaitMs !== undefined)
    previousWorkerWaitMs = timings.previousWorkerWaitMs;
  if (timings.workerSilenceLimitMs !== undefined)
    workerSilenceLimitMs = timings.workerSilenceLimitMs;
  if (timings.lingerMs !== undefined) lingerMs = timings.lingerMs;
}

/** Test-only: empty the registry, clear pending kill timers, forget the exit hook. */
export function __resetJobsForTests(): void {
  for (const entry of jobs.values()) {
    clearEntryTimers(entry);
    removeBrowserTmpDir(entry);
  }
  jobs.clear();
  previousWorkerWaitMs = PREVIOUS_WORKER_EXIT_WAIT_MS;
  workerSilenceLimitMs = WORKER_SILENCE_LIMIT_MS;
  lingerMs = TERMINAL_CHILD_LINGER_MS;
  process.off('exit', killRunningJobs);
  delete globalForJobs.__syncJobsExitHook;
}

/**
 * Order a job's accounts so INTERACTIVE providers come FIRST. The worker syncs every bank at
 * once, one lane per bank, and starts the lanes in the order their first account appears
 * (DECISIONS #102), so the Chromium windows the user may have to act in open first, while
 * they are still at the screen. Stable otherwise: both partitions keep their relative order,
 * so each bank's accounts reach its lane in config order and the cards of one login stay
 * together. No interactive account → the input array is returned as-is.
 */
export function orderAccountsForSync<T extends { provider: string }>(accounts: T[]): T[] {
  const interactive = accounts.filter((a) => INTERACTIVE_PROVIDERS.has(a.provider));
  if (interactive.length === 0) return accounts;
  return [...interactive, ...accounts.filter((a) => !INTERACTIVE_PROVIDERS.has(a.provider))];
}

interface JobAccountSpec {
  ynabAccountId: string;
  ynabAccountName: string;
  provider: string;
  itemName?: string;
  providerAccountNumber?: string;
  startDate: string;
  maxMonths: number;
  windows?: DateWindow[];
  priorSessionId?: string;
}

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}
function monthsAgo(n: number): string {
  const d = new Date();
  d.setMonth(d.getMonth() - n);
  return ymd(d);
}

/** Minimal shape `buildJobCredentials` needs from an account mapping. */
export interface CredentialLookupSource {
  ynabAccountName: string;
  provider: string;
  itemName?: string;
}

/**
 * Build the credential payload for one job: the YNAB token plus the bank
 * credential entries for exactly the items THIS job's accounts need — never
 * the whole bundle. Keyed by the resolved 1Password item name
 * (`resolveCredentialItemName`), so multiple accounts sharing one item (e.g.
 * two Isracard cards under one login) collapse to a single entry.
 *
 * Two distinct failure modes, handled differently:
 *  - An unresolvable provider (a typo in `config/accounts.json` — `m.provider`
 *    isn't a known `ProviderType`, so `resolveCredentialItemName` falls through
 *    to `undefined` despite its `string` return type) is a config bug on ONE
 *    account; it throws immediately, naming the provider + account, rather
 *    than folding into the collect-all pass below (a different fix than a
 *    login that is not loaded, so keeping the message focused).
 *  - A resolved item missing from `bankMap` is collected across ALL mappings
 *    and thrown as ONE error naming every missing item — better to report the
 *    whole gap up front than fail the job start once per item across retries.
 */
export function buildJobCredentials(
  mappings: CredentialLookupSource[],
  ynabToken: string,
  bankMap: Record<string, Record<string, string>>
): JobCredentials {
  const banks: Record<string, Record<string, string>> = {};
  const missingItems: string[] = [];
  for (const m of mappings) {
    const itemName = resolveCredentialItemName(m.provider as ProviderType, m.itemName);
    if (!itemName) {
      throw new Error(
        `Unknown provider "${m.provider}" for account "${m.ynabAccountName}" — check config/accounts.json`
      );
    }
    // already resolved, or already recorded as missing (accounts sharing one item)
    if (itemName in banks || missingItems.includes(itemName)) continue;
    const item = bankMap[itemName];
    if (!item) {
      missingItems.push(itemName);
      continue;
    }
    banks[itemName] = { ...item };
  }
  if (missingItems.length > 0) {
    const names = missingItems.map((name) => `"${name}"`).join(', ');
    throw new Error(
      `The 1Password login(s) ${names} are not loaded: restart the app so it reads config/accounts.json again`
    );
  }
  return { ynabAccessToken: ynabToken, banks };
}

/**
 * Shown on a OneZero account whose stored token is a legacy single-use one that has already
 * logged in. A refresh now stores the long-lived idToken (DECISIONS #94), so this is the
 * last code such an account needs.
 */
export const ONEZERO_NEEDS_CODE_MESSAGE =
  'The saved OneZero token was single-use and is spent — click "Refresh token" for one phone call, then "Sync again". The app then keeps a long-lived token, so later syncs need no call.';

/** Shown on a OneZero account with no saved token: a new setup, or its token item was deleted. */
export const ONEZERO_NO_TOKEN_MESSAGE =
  'The app has no saved OneZero token yet. Click "Refresh token" for one phone call, then "Sync again". The app then keeps a long-lived token, so later syncs need no call.';

/** A OneZero account's credential item and its stored token in the loaded bundle (absent when it has none). */
function oneZeroItemToken(
  account: JobAccountSpec,
  bankMap: Record<string, Record<string, string>>
): { item: string; token: string | undefined } {
  const item = resolveCredentialItemName('oneZero', account.itemName);
  return { item, token: bankMap[item]?.[ONEZERO_TOKEN_FIELD] };
}

/**
 * Claim each OneZero account's token in ONE pass: an idToken is reusable and every account
 * on it runs; a fresh single-use token is taken by the first account on its item, which runs;
 * a spent one (including a second account on an item the first just took) needs a new code.
 */
function takeOneZeroTokens(
  accounts: JobAccountSpec[],
  bankMap: Record<string, Record<string, string>>
): {
  runnable: JobAccountSpec[];
  needsCode: JobAccountSpec[];
  /** The items whose fresh single-use token THIS call spent — given back if the worker never starts. */
  takenItems: string[];
} {
  const runnable: JobAccountSpec[] = [];
  const needsCode: JobAccountSpec[] = [];
  const takenItems: string[] = [];
  for (const a of accounts) {
    let use: OneZeroTokenUse | undefined;
    if (a.provider === 'oneZero') {
      const { item, token } = oneZeroItemToken(a, bankMap);
      use = takeOneZeroToken(item, token);
      if (use === 'taken') takenItems.push(item);
    }
    (use === 'spent' ? needsCode : runnable).push(a);
  }
  return { runnable, needsCode, takenItems };
}

/**
 * The setup text when this server cannot present the OneZero app's client certificate
 * (DECISIONS #119), for a job with a OneZero account; `undefined` when the file loads or the job
 * has none (another provider never reads the file). Any other failure of the check propagates.
 */
function oneZeroCertificateProblem(accounts: JobAccountSpec[]): string | undefined {
  if (!accounts.some((a) => a.provider === 'oneZero')) return undefined;
  try {
    prepareOneZeroClientCert();
    return undefined;
  } catch (error) {
    if (!isOneZeroClientCertError(error)) throw error;
    // A file open to other users says so too (DECISIONS #130): its mode, never its content.
    const openMode = oneZeroClientPemModeWarning(error.pemPath);
    return openMode === undefined ? describeError(error) : `${describeError(error)} ${openMode}`;
  }
}

/** True when starting this job would reach a spawn: some account is not a OneZero one with a spent token. */
function wouldSpawn(
  accounts: JobAccountSpec[],
  bankMap: Record<string, Record<string, string>>
): boolean {
  return accounts.some((a) => {
    if (a.provider !== 'oneZero') return true;
    const { item, token } = oneZeroItemToken(a, bankMap);
    return oneZeroTokenState(item, token) !== 'spent';
  });
}

/**
 * Wait until no OTHER entry could still produce or own a child. Each other entry is waited on
 * in two steps — its pre-spawn phase must end (it may yet spawn), then its child, if any, must
 * close — and the whole set is re-evaluated after every wake, because it changes while we wait.
 * A finished job's leftover child is group-killed here (idempotent) so the wait is bounded by
 * the kill grace. 'abandoned' when THIS start was cancelled meanwhile; 'timeout' at `ms`.
 */
async function waitForOtherWorkers(
  self: JobEntry,
  ms: number
): Promise<'clear' | 'timeout' | 'abandoned'> {
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  // Ref'd on purpose: nothing else need be pending, and the wait must still end.
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve();
    }, ms);
  });
  try {
    for (;;) {
      if (self.cancelRequested || self.state.status !== 'running') return 'abandoned';
      const wakes: Promise<void>[] = [];
      for (const other of jobs.values()) {
        if (other === self) continue;
        if (other.preSpawn) {
          wakes.push(other.preSpawnDone);
        } else if (hasLiveChild(other)) {
          if (other.state.status !== 'running') killJobGroup(other);
          wakes.push(other.whenClosed);
        }
      }
      if (wakes.length === 0) return 'clear';
      if (expired) return 'timeout';
      await Promise.race([deadline, self.cancelSignal, ...wakes]);
    }
  } finally {
    clearTimeout(timer);
  }
}

/** Shown on a start that found the previous worker still alive at the end of the wait. */
export const PREVIOUS_WORKER_STILL_RUNNING_MESSAGE =
  'The previous sync is still shutting down — wait a few seconds and try again.';

/**
 * A job that failed as a whole before anything spawned: a terminal `JobState` with NO accounts
 * and a job-level `error`, folded through the same reducer as everything else (DECISIONS
 * #122). `/sync` paints every planned row from that error (`mapJobStateToSnapshot`), so the
 * job needs no placeholder accounts — until #122 it fabricated one per requested id (an
 * unknown provider, the id as the name) so that no planned row stayed "queued" forever.
 * Two producers: a config problem (`config`: no usable `config/accounts.json`, or none of the
 * requested accounts in it) and credentials that are not ready (`auth`).
 */
function jobErrorState(jobId: string, errorType: SyncErrorType, message: string): JobState {
  return applyEvent(initJobState(jobId, []), jobErrorEvent(errorType, message));
}

/**
 * Shown on a check's account whose waiting review session still has rows: refused before any
 * sign-in, as `config` (a person's step, never a bank's text).
 */
export const WAITING_SESSION_REFUSAL =
  "Finish reviewing this account's waiting sync first: the balance cannot match while its rows are not in YNAB.";

/**
 * Shown on a requested account that `config/accounts.json` does not contain, while the others
 * in the job sync (DECISIONS #122). Until then it was dropped from the job, and `/sync` left
 * its row "queued" forever. Names the id: the account has no name the job could know.
 */
export function notConfiguredMessage(accountId: string): string {
  return (
    `This account (${accountId}) is not in config/accounts.json. Edit it, or sync from the ` +
    'dashboard, which lists what is configured.'
  );
}

/**
 * Shown when none of the requested ids is in `config/accounts.json` any more: the dashboard
 * that planned the sync was loaded before the file changed. Until #122 this was a "done" job
 * with nothing in it, and `/sync` showed "Sync complete" over rows stuck at "Queued".
 */
export const NO_REQUESTED_ACCOUNTS_MESSAGE =
  'None of the accounts this sync asked for is in config/accounts.json any more. Reload the ' +
  'dashboard and sync again, or add them back to config/accounts.json.';

/**
 * Fold a worker failure into a terminal `JobState`: synthesize an
 * `account-error` (with `message`) for every account NOT already terminal
 * (accounts that finished before the failure keep their real result), close
 * with `all-done`, then override the top-level `status` to `'error'`. Without this fold, accounts left
 * in `queued` render as an empty, error-free result — the UI
 * (`mapJobStateToSnapshot`) branches only on per-account `phase`/`error`,
 * never on top-level `status`.
 *
 * The non-terminal pre-filter stays HERE (caller-side, per
 * `buildSetupFailureEvents`'s doc comment) — only the account-error +
 * all-done event SHAPE is shared. Folding the shared events' trailing
 * `all-done` through `applyEvent` lands `status` at `'done'` same as any
 * other fully-folded terminal state; the `'error'` override below is applied
 * AFTER the fold because the job never actually ran to completion.
 */
function workerFailureJobState(
  state: JobState,
  message: string,
  errorType: SyncErrorType = 'unknown'
): JobState {
  const nonTerminalIds = state.accounts
    .filter((a) => a.phase !== 'done' && a.phase !== 'error')
    .map((a) => a.accountId);
  const events = buildSetupFailureEvents(nonTerminalIds, message, errorType);
  const next = events.reduce((acc, event) => applyEvent(acc, event), state);
  return { ...next, status: 'error' };
}

/**
 * Fold an unexpected worker death into a terminal `JobState`. Applies when the
 * child closes while the job is still `running` — the event stream never
 * completed, REGARDLESS of exit code (an incomplete stream with code 0 is just
 * as anomalous as a nonzero one, e.g. a crash at import time before a single
 * event line). Delegates the per-account fold to `workerFailureJobState`.
 *
 * Edge case: if every account is already terminal and only the final
 * `all-done` line went missing, no synthetic errors are folded and the exit
 * code alone decides the status — the results themselves are complete.
 * Defensive only: in practice the reducer resolves the all-terminal case to
 * `status: 'done'` the instant the last account goes terminal, before `close`
 * fires, so this branch is unreachable from the call site.
 */
function workerExitJobState(
  state: JobState,
  code: number | null,
  signal: NodeJS.Signals | null
): JobState {
  const allTerminal = state.accounts.every((a) => a.phase === 'done' || a.phase === 'error');
  if (allTerminal) {
    const next = applyEvent(state, { v: 1, accountId: '', type: 'all-done' });
    return code === 0 ? next : { ...next, status: 'error' };
  }
  const cause = code !== null ? `code ${code}` : `signal ${signal ?? 'unknown'}`;
  return workerFailureJobState(
    state,
    `sync worker exited unexpectedly (${cause}) before reporting results — what it logged is in ${LOG_FILE_RELATIVE_PATH}`
  );
}

/**
 * Start a real sync over the given YNAB account ids. Returns the job id immediately.
 * Throws `SyncAlreadyRunningError` if another job is still `running` — checked
 * BEFORE any config/credential I/O or spawn.
 */
export async function startSyncJob(
  accountIds: string[],
  /**
   * `months` absent or `undefined`: the server's default lookback. `kind: 'check'` reads each
   * account's balance and rows and writes nothing to YNAB or to a session; it always looks back
   * the full 12 months (the worker narrows the window per account) and ignores `months`.
   */
  opts: {
    months?: number | undefined;
    kind?: 'sync' | 'check';
    windows?: Record<string, DateWindow[]> | undefined;
    priorSessionIds?: Record<string, string> | undefined;
  } = {}
): Promise<{ jobId: string }> {
  // Before anything else (DECISIONS #158): a refusal here is a 428 the route shows as is; past
  // this point a missing acknowledgement would surface as an `auth` job error from getYnabToken.
  requireYnabAcknowledged();
  pruneJobs();
  const running = findRunningJob();
  if (running) throw new SyncAlreadyRunningError(running.state.jobId, running.state.kind ?? 'sync');
  const isCheck = opts.kind === 'check';
  // A sync's state carries no kind (absent means a sync), so a sync start is unchanged.
  const withKind = (state: JobState): JobState => (isCheck ? { ...state, kind: 'check' } : state);

  // Reserve the slot NOW — before the first await — so a second request arriving while
  // accounts/credentials resolve sees this job as running. Checking and then registering
  // after an await left a window in which two clicks spawned two scrapers.
  const jobId = randomUUID();
  const entry = newJobEntry(withKind(initJobState(jobId, [])));
  jobs.set(jobId, entry);
  // Every "terminal without a spawn" exit: commit the final state, hand back the pollable id.
  const terminal = (state: JobState): { jobId: string } => {
    commit(entry, withKind(state));
    return { jobId };
  };

  // Tokens this start took and has not yet handed to a spawned worker: given back by the
  // catch below if anything throws before the spawn succeeds.
  let heldTokens: string[] = [];
  // Cancelled (or otherwise no longer running) while awaiting: end quietly — no tokens, no spawn.
  const abandoned = (): boolean => entry.cancelRequested || entry.state.status !== 'running';

  try {
    const months = isCheck
      ? SYNC_MONTHS_MAX
      : (opts.months ??
        envInt('SYNC_DEFAULT_MONTHS', 1, { min: SYNC_MONTHS_MIN, max: SYNC_MONTHS_MAX }));
    // Before the first await, so a screen re-attaching during it gets the window too.
    if (!isCheck) entry.months = months;
    // An account write that passed its job check before the slot was reserved may still be on
    // its way to disk: wait for it, so this job never reads the mappings it replaces.
    await sharedWriteLock(ACCOUNTS_CONFIG_LOCK)(async () => {});
    const loaded = await loadSyncAccounts();
    if (abandoned()) return { jobId };
    if (!loaded.ok) {
      // A config problem is a job-level failure the screen can show, not a 500 with nothing to
      // poll. The message names the file, what is wrong and the fix (DECISIONS #122).
      return terminal(jobErrorState(jobId, 'config', loaded.message));
    }
    const { mappings } = loaded;
    const start = syncLookbackStart(months);

    const accounts: JobAccountSpec[] = orderAccountsForSync(
      accountIds
        .map((id) => mappings.find((m) => m.ynabAccountId === id))
        .filter((m): m is NonNullable<typeof m> => Boolean(m))
        .map((m) => {
          const acctWindows = isCheck ? undefined : opts.windows?.[m.ynabAccountId];
          const priorSessionId = isCheck ? undefined : opts.priorSessionIds?.[m.ynabAccountId];
          const a: JobAccountSpec = {
            ynabAccountId: m.ynabAccountId,
            ynabAccountName: m.ynabAccountName,
            provider: m.provider,
            startDate: acctWindows?.[0]?.start ?? start,
            maxMonths: maxMonthsForProvider(m.provider),
            ...(acctWindows?.length ? { windows: acctWindows } : {}),
            ...(priorSessionId ? { priorSessionId } : {}),
          };
          if (m.itemName) a.itemName = m.itemName;
          if (m.providerAccountNumber) a.providerAccountNumber = m.providerAccountNumber;
          return a;
        })
    );

    // None of the requested accounts is configured: say so (never spawn, never hit YNAB).
    if (accounts.length === 0) {
      return terminal(jobErrorState(jobId, 'config', NO_REQUESTED_ACCOUNTS_MESSAGE));
    }

    // Some are not: the rest sync, and each missing one is in the job from the first status
    // response, already failed as `config` with no name or provider invented for it, so no
    // screen (a second tab attaching to this job included) shows it "queued" (DECISIONS #122).
    const configured = new Set(mappings.map((m) => m.ynabAccountId));
    const notConfigured = [...new Set(accountIds)].filter((id) => !configured.has(id));
    const state = withKind(
      initJobState(jobId, [
        ...accounts.map((a) => ({
          accountId: a.ynabAccountId,
          name: a.ynabAccountName,
          provider: a.provider,
          ...(a.windows
            ? {
                retry: {
                  windows: a.windows,
                  ...(a.priorSessionId ? { priorSessionId: a.priorSessionId } : {}),
                },
              }
            : {}),
        })),
        ...notConfigured.map((accountId) => ({ accountId })),
      ])
    );
    commit(
      entry,
      notConfigured.reduce(
        (acc, accountId) =>
          applyEvent(acc, {
            v: 1,
            accountId,
            type: 'account-error',
            errorType: 'config',
            message: notConfiguredMessage(accountId),
          }),
        state
      )
    );

    // A check compares the provider's balance with YNAB's cleared balance, which cannot match
    // while a waiting session's rows are not in YNAB. Such an account is refused here, before any
    // credential, token or spawn, while the other accounts are checked (a waiting session with no
    // rows left is not refused).
    let checkable = accounts;
    if (isCheck) {
      const summaries = await listSessions();
      if (abandoned()) return { jobId };
      const refused = new Map<string, string>();
      for (const a of accounts) {
        if (hasWaitingRows(summaries, a.ynabAccountId)) {
          refused.set(a.ynabAccountId, WAITING_SESSION_REFUSAL);
        }
      }
      if (refused.size > 0) {
        checkable = accounts.filter((a) => !refused.has(a.ynabAccountId));
        commit(
          entry,
          [...refused].reduce(
            (acc, [accountId, message]) =>
              applyEvent(acc, {
                v: 1,
                accountId,
                type: 'account-error',
                errorType: 'config',
                message,
              }),
            entry.state
          )
        );
        if (checkable.length === 0) return terminal(entry.state);
      }
    }

    // Resolve credentials BEFORE spawning — a detached child can't prompt for a
    // locked 1Password vault, so if the in-memory bundle isn't ready (thrown as
    // CredentialsNotLoadedError) or is missing an item this job needs (thrown by
    // buildJobCredentials), fail fast: no spawn, just a terminal job the status
    // endpoint/UI can surface like any other setup failure.
    let ynabToken: string;
    let bankMap: Record<string, Record<string, string>>;
    try {
      ynabToken = getYnabToken();
      bankMap = getBankCredentialsMap();
      buildJobCredentials(checkable, ynabToken, bankMap); // validate EVERY account first
    } catch (error) {
      // Credentials are their own kind of failure (`auth`), never a config one.
      return terminal(jobErrorState(jobId, 'auth', describeError(error)));
    }

    // OneZero signs in with the OneZero app's client certificate from a local file (DECISIONS
    // #119). When this machine cannot present it, the worker's OneZero login fails before it
    // sends anything, but after the worker's first event, so a single-use token handed to it
    // would count as spent (DECISIONS #76) and the next sync would cost a phone call. Checked
    // here instead, before any token is taken: those accounts fail with the setup text, and
    // their tokens are left as they were.
    const certificateProblem = oneZeroCertificateProblem(checkable);
    const signable = certificateProblem
      ? checkable.filter((a) => a.provider !== 'oneZero')
      : checkable;
    if (certificateProblem !== undefined) {
      const certificateErrors = buildSetupFailureEvents(
        checkable.filter((a) => a.provider === 'oneZero').map((a) => a.ynabAccountId),
        certificateProblem,
        'config' // a local setup file, like the config/ ones (DECISIONS #122)
      ).filter((e) => e.type !== 'all-done'); // the reducer reaches 'done' once all are terminal
      commit(
        entry,
        certificateErrors.reduce((acc, event) => applyEvent(acc, event), entry.state)
      );
      if (signable.length === 0) return terminal(entry.state);
    }

    // The previous job's worker may still be dying (cancel/watchdog mark a job terminal at
    // once; the kill lands a moment later). Never run two workers at once: wait for it to
    // close, and if it will not, fail this start instead of spawning. Before the OneZero
    // tokens are taken, so a refused start never spends one.
    if (wouldSpawn(signable, bankMap)) {
      const outcome = await waitForOtherWorkers(entry, previousWorkerWaitMs);
      if (outcome === 'abandoned' || abandoned()) return { jobId };
      if (outcome === 'timeout') {
        return terminal(workerFailureJobState(entry.state, PREVIOUS_WORKER_STILL_RUNNING_MESSAGE));
      }
    }

    // A stored idToken is reusable; a legacy single-use OTP token works for ONE login (see
    // `onezero-token-freshness.ts`). An account whose single-use token is already used is
    // never handed to the worker: it shows "Refresh token" at once while the rest of the job
    // runs. Credentials errors above take precedence, so a fresh token is only spent once the
    // job is known to spawn. (Spent at job start, not at the login itself: a cancel before
    // OneZero's turn costs one extra call.)
    const { runnable, needsCode, takenItems } = takeOneZeroTokens(signable, bankMap);
    heldTokens = takenItems;
    if (needsCode.length > 0) {
      const codeErrors = needsCode
        .flatMap((a) =>
          buildSetupFailureEvents(
            [a.ynabAccountId],
            oneZeroItemToken(a, bankMap).token === undefined
              ? ONEZERO_NO_TOKEN_MESSAGE
              : ONEZERO_NEEDS_CODE_MESSAGE,
            'tokenExpired'
          )
        )
        .filter((e) => e.type !== 'all-done'); // the reducer reaches 'done' once all are terminal
      commit(
        entry,
        codeErrors.reduce((acc, event) => applyEvent(acc, event), entry.state)
      );
      if (runnable.length === 0) return terminal(entry.state);
    }
    // A subset of the accounts validated above — cannot throw. A skipped token never leaves.
    const credentials: JobCredentials = buildJobCredentials(runnable, ynabToken, bankMap);

    // The web process holds these same raw values (about to be written to the
    // child's stdin) — register them here too. Scraper libraries can write
    // secrets to stderr directly, and the web process is the one logging it
    // (see the stderr handler below), so it needs its own registry, independent
    // of the child's (`redact.ts`'s registry is module-level, per-process).
    registerSecretValues(collectJobSecretValues(credentials));

    const projectRoot = getProjectRoot();
    const spec: JobSpec = {
      budgetId: getBudgetId(),
      sessionsDir: path.join(projectRoot, 'data', 'sessions'),
      historySinceDate: monthsAgo(18),
      staggerMs: envInt('SYNC_STAGGER_MS', 45_000, { min: 0, max: MAX_STAGGER_MS }),
      showBrowser: process.env.ISRAELI_BANKS_SHOW_BROWSER === 'true',
      accounts: runnable,
      credentials,
      // The worker's timing report (src/sync/sync-timings-io.ts) is matched to this job by id,
      // and its start latency is measured from the moment this start reserved the slot.
      jobId,
      traceparent: formatTraceparent(entry.trace),
      requestedAt: entry.startedAt,
      timingsDir: path.join(projectRoot, ...TIMINGS_DIR),
      // Where each account's balance check goes: a check job's result, or what a sync saves
      // beside its session.
      checksDir: path.join(projectRoot, ...CHECKS_DIR),
      // Only a check job says it is one; a sync's spec has no kind.
      ...(isCheck ? { kind: 'check' as const } : {}),
    };

    ensureExitHook();
    const providers = [...new Set(runnable.map((a) => a.provider))].join(', ');
    logJob(entry, 'job.started', {
      msg: `[sync] job started: ${runnable.length} account(s) (${providers})`,
      attrs: { kind: isCheck ? 'check' : 'sync', accounts: runnable.length, providers },
    });

    // The worker's code comes from the checkout; its cwd is the data root. They are the same
    // directory except in demo mode, whose data root is a temporary one (DECISIONS #129).
    const worker = workerCommand(getCodeRoot());
    const browserTmpDir = mkdtempSync(path.join(os.tmpdir(), 'ynab-sync-browser-')); // rule 12
    entry.browserTmpDir = browserTmpDir;
    // An allow-list, not this server's environment (DECISIONS #130); no ISRAELI_BANKS_VAULT:
    // the child never calls `op`.
    const childEnv = workerEnv(process.env, { PUPPETEER_TMP_DIR: browserTmpDir });
    // A OneZero login reads the OneZero app's client certificate from this file (DECISIONS
    // #119); naming it keeps the worker off any cwd guess. No file is read here.
    pinOneZeroClientPemPath(projectRoot, childEnv);
    const child = spawn(worker.command, worker.args, {
      cwd: projectRoot,
      detached: true, // own process group: one kill reaches the worker (not Chromium: rule 11)
      stdio: ['pipe', 'pipe', 'pipe'],
      // Next types `ProcessEnv` with a required NODE_ENV; the allow-list carries it only when set.
      env: childEnv as NodeJS.ProcessEnv,
    });

    entry.child = child;
    entry.closed = false;
    if (child.pid !== undefined) {
      logJob(entry, 'worker.spawned', {
        msg: `[sync-cli] worker started as process ${child.pid}`,
        attrs: { pid: child.pid },
      });
    }

    // The no-progress watchdog: every stdout event line re-arms it (stderr does not — see
    // `WORKER_SILENCE_LIMIT_MS`).
    const armWatchdog = (): void => {
      if (entry.closed) return;
      if (entry.watchdog) clearTimeout(entry.watchdog);
      entry.watchdog = setTimeout(() => onSilence(), workerSilenceLimitMs);
    };
    const onSilence = (): void => {
      entry.watchdog = undefined;
      if (entry.closed) return; // a finished job's pid is never signalled
      const silence = describeSilence(workerSilenceLimitMs);
      logJob(entry, 'worker.silent', {
        msg: `[sync-cli] watchdog: no worker output for ${silence}`,
        code: 'WORKER_SILENT',
        attrs: { limitMs: workerSilenceLimitMs },
      });
      killJobGroup(entry);
      if (entry.state.status === 'running') {
        commit(
          entry,
          workerFailureJobState(
            entry.state,
            `The sync made no progress for ${silence} and was stopped — try again.`
          )
        );
      }
    };
    armWatchdog();

    // The child can die before it reads its JobSpec (a crash at import time, a bad tsx
    // path). The write then fails with EPIPE, delivered as an 'error' EVENT on the stdin
    // stream — with no listener Node re-throws it as an uncaught exception and takes the
    // web server down. Log it (redacted: the spec holds raw credentials) and let the
    // 'close' handler below record the death as it does for any other early exit.
    child.stdin?.on('error', (err: Error) => {
      logJob(entry, 'worker.spawn_failed', {
        msg: '[sync-cli stdin]',
        error: err.message,
        code: 'WORKER_SPAWN_FAILED',
        attrs: { stage: 'stdin' },
      });
    });

    // Fold NDJSON stdout → JobState (buffer partial lines). Failures are logged, never
    // swallowed — but never with the line's content unredacted, and at most
    // DIAGNOSTIC_LOG_LIMIT_PER_JOB lines per job so a broken worker cannot flood the terminal.
    const budgets = {
      malformed: DIAGNOSTIC_LOG_LIMIT_PER_JOB,
      reducer: DIAGNOSTIC_LOG_LIMIT_PER_JOB,
      oversize: 1, // one line is enough: the point is that it happened, and its content is never logged
    };
    const diagnostic = (kind: keyof typeof budgets, prefix: string, text?: () => string): void => {
      if (budgets[kind] <= 0) return;
      budgets[kind] -= 1;
      const fields = { msg: prefix, attrs: { why: kind } };
      const code = 'WORKER_OUTPUT_UNUSABLE';
      logJob(entry, 'worker.output_unusable', {
        ...fields,
        code,
        ...(text ? { error: text() } : {}),
      });
    };
    const dropOversize = (): void =>
      diagnostic(
        'oversize',
        `[sync-cli] dropped an oversized worker stdout line (over ${STDOUT_LINE_CAP_CHARS} characters); content not logged`
      );
    /**
     * Fold one complete stdout line. Returns whether it was a `job-error` event the reducer took:
     * the only line a worker writes before any login and still has its OneZero tokens unused
     * (see `mayHaveLoggedIn` below). Every other outcome is `false`, so the rule fails closed.
     */
    const foldLine = (line: string): boolean => {
      if (line.length > STDOUT_LINE_CAP_CHARS) {
        dropOversize();
        return false;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // silent-ok: `diagnostic` logs it, the first few times in a job.
        // Never its text: a library that prints on stdout could print a row.
        diagnostic(
          'malformed',
          '[sync-cli malformed line]',
          () => `a line of ${line.length} characters that is not JSON`
        );
        return false;
      }
      if (isWorkerChildReport(parsed)) {
        // Rule 11: never folded into the job state. A rejected report is described, never
        // echoed (redaction misses a secret that JSON escaped).
        const pid = parsed.pid;
        const reject = (why: string): void =>
          diagnostic(
            'malformed',
            '[sync-cli malformed line]',
            () => `a ${parsed.type} report ${why}`
          );
        if (!isReapableChildPid(pid, child.pid)) reject(`with an unusable pid (${typeof pid})`);
        else if (parsed.type === 'child-exited') entry.workerChildren.delete(pid);
        else if (entry.workerChildren.size >= MAX_WORKER_CHILDREN) {
          reject(`over the ${MAX_WORKER_CHILDREN}-child cap`);
        } else entry.workerChildren.add(pid);
        return false;
      }
      try {
        // Stamped on receipt: a `waiting` line's pause ends `waitMs` from now (DECISIONS #105).
        const event = parsed as SyncEvent;
        commit(entry, applyEvent(entry.state, event, { receivedAt: Date.now() }));
        if (event.type === 'session' && typeof event.sessionId === 'string') {
          void closeSupersededSessionsFor(event.sessionId).catch(() => {
            // silent-ok: closeSupersededSessionsFor logs its own failures.
          });
        }
      } catch (error) {
        // silent-ok: `diagnostic` logs it, the first few times in a job.
        diagnostic('reducer', '[sync-cli event error]', () => describeError(error));
        return false;
      }
      return (parsed as { type?: unknown }).type === 'job-error';
    };
    let buf = '';
    let discarding = false; // inside an oversized line: skip to its newline
    // Whether the worker may have reached a login, and so used its OneZero tokens (rule 9). Its
    // first event precedes any login, and the one event it writes and then stops without any
    // login is a `job-error` (a rules file it cannot use, DECISIONS #122). So a worker whose
    // stdout held nothing but `job-error` lines never logged in, and a close gives its tokens
    // back. ANY other stdout sets this: an event, a child report, an unparseable, blank or
    // oversized line, or an unterminated tail at close. It fails closed.
    let mayHaveLoggedIn = false;
    // A multi-byte character (Hebrew account names) can straddle two chunks.
    const decoder = new StringDecoder('utf8');
    child.stdout?.on('data', (chunk: Buffer) => {
      let text = decoder.write(chunk);
      if (discarding) {
        const end = text.indexOf('\n');
        if (end < 0) return;
        text = text.slice(end + 1);
        discarding = false;
      }
      buf += text;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) {
          mayHaveLoggedIn = true;
          continue;
        }
        armWatchdog();
        if (!foldLine(line)) mayHaveLoggedIn = true;
      }
      if (buf.length > STDOUT_LINE_CAP_CHARS) {
        buf = '';
        discarding = true;
        mayHaveLoggedIn = true;
        dropOversize();
      }
    });

    // stderr is server-only diagnostics — NEVER forwarded to the client. Scraper
    // libraries can write secrets to stderr directly, so each line is redacted as it is printed and
    // appended to the log file (`logWorkerOutput`; the web process registered the same secret
    // values above). It gets the line as it came: one that holds a record of the worker's own is
    // read first and its texts redacted after, because redacting JSON can break it. The server
    // appends the worker's lines, and the worker never holds a handle on the log file (DECISIONS #125, #173).
    //
    // Redaction masks a secret VALUE, and a value that straddles two chunks matches in neither,
    // so stderr is buffered by LINE like stdout: complete lines are redacted and logged (one
    // console.error each), the unterminated tail waits for the next chunk and is flushed when
    // the child closes. Unlike an oversized stdout line, an over-cap tail is still logged (it is
    // the only diagnostic) — redacted, then the buffer starts afresh.
    const stderrDecoder = new StringDecoder('utf8');
    let stderrTail = '';
    const logStderrLine = (line: string): void => {
      const text = line.trimEnd();
      if (text) runWithTrace(entry.trace, () => logWorkerOutput(jobId, text));
    };
    const flushStderrTail = (): void => {
      stderrTail += stderrDecoder.end();
      const rest = stderrTail;
      stderrTail = '';
      logStderrLine(rest);
    };
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail += stderrDecoder.write(chunk);
      let nl: number;
      while ((nl = stderrTail.indexOf('\n')) >= 0) {
        const line = stderrTail.slice(0, nl);
        stderrTail = stderrTail.slice(nl + 1);
        logStderrLine(line);
      }
      if (stderrTail.length > STDOUT_LINE_CAP_CHARS) {
        const rest = stderrTail;
        stderrTail = '';
        logStderrLine(rest);
      }
    });

    child.on('error', (err) => {
      logJob(entry, 'worker.spawn_failed', {
        msg: '[sync-cli spawn error]',
        error: err.message,
        code: 'WORKER_SPAWN_FAILED',
        attrs: { stage: 'spawn' },
      });
      // No pid means the spawn itself failed (a missing `tsx`, …): the worker never ran, so
      // it never logged in and its OneZero token is still good. A pid means a worker started
      // (this 'error' is then a kill/send failure) and may have used the token — never
      // restore it then. Node may follow with 'close' or not, so a pid-less child counts as
      // closed here too.
      if (child.pid === undefined) {
        giveBackOneZeroTokens(takenItems);
        entry.markClosed();
      }
      // A spawn failure has the same invisible-failure mode as a mid-run death —
      // accounts stuck in `queued` with no error. Same per-account fold; message
      // redacted before it can reach the client (the catch-block precedent
      // above), though a spawn error is normally OS-level (e.g. ENOENT).
      if (entry.state.status === 'running') {
        commit(
          entry,
          workerFailureJobState(entry.state, `sync worker failed to start: ${redact(err.message)}`)
        );
      }
    });

    // 'close', NOT 'exit': when 'exit' fires the stdio streams may still hold
    // buffered NDJSON (final account-done/all-done lines parse AFTER the
    // handler), which would let the fold stamp a stale synthetic error onto a
    // run that actually completed. 'close' fires only once stdio is drained, so
    // still-`running` here soundly means the event stream never completed.
    child.on('close', (code, signal) => {
      flushStderrTail(); // the last partial line is not lost
      entry.markClosed(); // also reaps the worker's children (rule 11) and clears the timers
      // 'close' fires only after stdio is drained: a worker that said nothing, or nothing but
      // `job-error` lines, never reached a login, so its OneZero tokens are still good. Bytes
      // left without a newline are a line never folded: they count as anything else.
      if (discarding || buf.trim() !== '' || decoder.end() !== '') mayHaveLoggedIn = true;
      if (!mayHaveLoggedIn) giveBackOneZeroTokens(takenItems);
      logWorkerEnd(entry, code, signal);
      if (entry.state.status === 'running') {
        commit(entry, workerExitJobState(entry.state, code, signal));
      }
    });

    // Last, after every handler is attached: if this throws, the 'close' handler above can
    // still record the child's exit (see the catch below).
    child.stdin?.end(JSON.stringify(spec));

    return { jobId };
  } catch (error) {
    // Resolution itself failed (config unreadable, an unexpected throw): a reservation left
    // behind would block every future sync until restart — the TTL never prunes `running`.
    // Tokens taken but never handed to a spawned worker go back with it.
    if (hasLiveChild(entry)) {
      // A throw AFTER the spawn: deleting the entry would orphan a live worker that nothing
      // could wait for or kill. Keep it, stop the child, and report a failed (pollable) job.
      // No token is restored here: the worker may have logged in (the 'close' rule decides).
      logJob(entry, 'worker.spawn_failed', {
        msg: '[sync-cli setup error]',
        error,
        code: 'WORKER_SPAWN_FAILED',
        attrs: { stage: 'setup' },
      });
      killJobGroup(entry);
      commit(
        entry,
        workerFailureJobState(
          entry.state,
          `sync worker setup failed — the details are in ${LOG_FILE_RELATIVE_PATH}`
        )
      );
      return { jobId };
    }
    if (entry.child === null) giveBackOneZeroTokens(heldTokens);
    removeBrowserTmpDir(entry); // rule 12: no child will close to remove it
    jobs.delete(jobId);
    throw error;
  } finally {
    entry.endPreSpawn(); // spawned, abandoned, terminal or thrown: nothing more will spawn
  }
}

/**
 * How the worker process ended: `worker.died` while its job still ran, `worker.exited` once the
 * job was over (by its own events, a cancel or the watchdog). Call it before the job's state
 * takes the death in.
 */
function logWorkerEnd(entry: JobEntry, code: number | null, signal: NodeJS.Signals | null): void {
  const pid = entry.child?.pid;
  if (pid === undefined) return; // it never started: `worker.spawn_failed` said so
  const how = code !== null ? `code ${code}` : `signal ${signal ?? 'unknown'}`;
  const attrs = { pid, exitCode: code ?? undefined, signal: signal ?? undefined };
  if (entry.state.status === 'running') {
    logJob(entry, 'worker.died', {
      msg: `[sync-cli] the worker ended before its job did (${how})`,
      code: 'WORKER_DIED',
      attrs,
    });
  } else {
    logJob(entry, 'worker.exited', { msg: `[sync-cli] the worker ended (${how})`, attrs });
  }
}

/** SIGTERM the worker's process group, then SIGKILL it after `KILL_GRACE_MS` (its Chromium: rule 11). Callers guard against a finished job's stale pid. */
function killJobGroup(entry: JobEntry): void {
  const pid = entry.child?.pid;
  // The closed guard: a child that has closed may have a recycled pid. Idempotent: one SIGTERM
  // and one SIGKILL timer per child, however many callers (cancel, watchdog, linger, next start).
  if (!pid || entry.closed || entry.killTimer) return;
  signalGroup(entry, 'worker', pid, 'SIGTERM');
  entry.killTimer = setTimeout(() => {
    if (entry.closed) return;
    signalGroup(entry, 'worker', pid, 'SIGKILL');
  }, KILL_GRACE_MS);
}

/** Signal process group `pid`; a group that is already gone is not an error, and is logged as such. */
function signalGroup(
  entry: JobEntry,
  target: 'worker' | 'browser',
  pid: number,
  signal: NodeJS.Signals,
  log?: typeof logEvent
): void {
  let delivered = true;
  try {
    process.kill(-pid, signal);
  } catch {
    // silent-ok: the record below says that the signal was not delivered.
    delivered = false; // group already gone
  }
  const msg = `[sync-cli] ${signal} to the ${target}'s processes${delivered ? '' : ': already gone'}`;
  const attrs = { target, pid, signal, delivered };
  logJob(entry, 'worker.signalled', { msg, attrs }, log);
}

/**
 * A reported child pid this server may group-kill (rule 11): a whole number from 2 to the int32
 * maximum (`kill(-1)` signals every process the user owns, `kill(-0)` this server's own group,
 * and a larger number would be left to Node's own range check), and neither this server, its
 * parent (the launcher), nor the worker.
 */
function isReapableChildPid(pid: unknown, workerPid: number | undefined): pid is number {
  return (
    typeof pid === 'number' &&
    Number.isInteger(pid) &&
    pid > 1 &&
    pid <= 0x7fffffff &&
    pid !== process.pid &&
    pid !== process.ppid &&
    pid !== workerPid
  );
}

/**
 * What a gone worker leaves, in this order: SIGKILL the group of every child it reported spawned
 * and not exited (rule 11), THEN remove its `PUPPETEER_TMP_DIR` (rule 12), so no browser is still
 * writing to it. `log`: the exit hook's writer, when this server is ending.
 */
function releaseWorkerLeftovers(entry: JobEntry, log?: typeof logEvent): void {
  for (const pid of entry.workerChildren) signalGroup(entry, 'browser', pid, 'SIGKILL', log);
  entry.workerChildren.clear();
  removeBrowserTmpDir(entry, log);
}

/** Remove the job's `PUPPETEER_TMP_DIR` and its contents (rule 12). Synchronous: the exit hook. */
function removeBrowserTmpDir(entry: JobEntry, log?: typeof logEvent): void {
  const dir = entry.browserTmpDir;
  if (dir === undefined) return;
  entry.browserTmpDir = undefined;
  try {
    // Retries cover a dying browser's last write racing the removal (ENOTEMPTY).
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  } catch (error) {
    const msg = '[sync-cli] could not remove the browser profile directory';
    const code = 'WORKER_LEFTOVER_KEPT';
    logJob(entry, 'worker.leftover_kept', { msg, error: describeError(error), code }, log);
  }
}

function giveBackOneZeroTokens(items: string[]): void {
  for (const item of items) markOneZeroTokenFresh(item);
}

/** "40 minutes" / "30 seconds" — the watchdog bound as a person reads it. */
function describeSilence(ms: number): string {
  return ms >= 60_000
    ? `${Math.round(ms / 60_000)} minutes`
    : `${Math.max(1, Math.round(ms / 1000))} seconds`;
}

/**
 * The job's state, stamped with when it was requested and, once terminal, when it ended, and
 * naming the log file while the server writes one.
 */
export function getJob(jobId: string): JobState | null {
  const entry = jobs.get(jobId);
  if (!entry) return null;
  const logFile = activeLogFile();
  return {
    ...entry.state,
    startedAt: entry.startedAt,
    ...(entry.months !== undefined ? { months: entry.months } : {}),
    ...(entry.terminalAt !== undefined ? { finishedAt: entry.terminalAt } : {}),
    ...(logFile !== null ? { logFile } : {}),
  };
}

/** The job running now, as `getJob` gives it, with a sync's lookback; null when none runs. */
export function getRunningJob(): { job: JobState; months?: number } | null {
  const entry = findRunningJob();
  const job = entry ? getJob(entry.state.jobId) : null;
  if (!entry || !job) return null;
  return { job, ...(entry.months !== undefined ? { months: entry.months } : {}) };
}

/**
 * Cancel a RUNNING job: group-kill the worker (SIGTERM, then SIGKILL after a grace period; its
 * Chromium: rule 11) and fold a synthetic `cancelled` event through the reducer,
 * so every account that had not finished reads as an error instead of spinning forever.
 * A late line the dying child still flushes before `close` (a `phase`/`counts`/`account-done`
 * for the in-flight account) keeps updating that account through the reducer — `status` alone
 * is pinned to `cancelled` — so real results still win over the synthetic error.
 * Returns false — and touches NOTHING — for an unknown or already-terminal job: a finished
 * job's child has exited, and signalling its stale pid (which the OS may have recycled) or
 * re-arming the SIGKILL timer would be aimed at some other process. Idempotent.
 */
export function cancelJob(jobId: string): boolean {
  const entry = jobs.get(jobId);
  if (!entry) return false;
  if (entry.state.status !== 'running') return false;
  // No child yet (the start is still resolving or waiting for a previous worker): there is
  // nothing to kill, but the start must never spawn — it re-checks this flag after each await.
  entry.requestCancel();
  // In the trace of the click that cancelled it; what follows is in the job's own.
  logEvent('job.cancel_requested', {
    msg: '[sync] cancel requested',
    jobId,
    attrs: { workerRunning: hasLiveChild(entry) },
  });
  killJobGroup(entry);
  commit(entry, applyEvent(entry.state, { v: 1, accountId: '', type: 'cancelled' }));
  return true;
}
