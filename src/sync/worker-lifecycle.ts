/**
 * Process-level guards for the spawned sync worker (`scripts/sync-cli.ts`), behind injected
 * deps so they are unit-tested against a FAKE process — never the test runner's own.
 *
 * What the worker could not do before this module: be interrupted mid-stagger (the flag was
 * read once per account, before a 45 s sleep), stop at all once an account was in flight
 * (`ScraperClient` exposes a timeout, never an abort), notice that the web server that
 * spawned it had died (the child is detached; nothing re-checks the parent), or die loudly
 * on an unhandled rejection inside a scraper library. Everything here is fail-safe:
 *  - SIGINT and SIGTERM both cancel; every pending `sleep()` returns early; each bank's lane
 *    stops at its next check (`runSyncJob` re-checks after the stagger).
 *  - If the run has not called `finished()` within `CANCEL_GRACE_MS` of a cancel, the
 *    worker emits a `cancelled` event naming an account in flight (so the web reducer folds
 *    every non-terminal account to an error instead of a spinner) and exits 130 — the only
 *    way to end an in-flight scrape.
 *  - `unhandledRejection` / `uncaughtException` → one REDACTED stderr line, exit 1. Never
 *    stdout: that is the NDJSON event stream. The line holds a log record with the stack and the
 *    causes, which the server writes to its log (`workerRecordLine`, DECISIONS #173); so do the
 *    lines about a cancel.
 *  - The parent's pid is polled every `PPID_POLL_MS`; a change (re-parented to init) means
 *    the server died — cancel, then the grace exit. The web's own `process.on('exit')`
 *    hook cannot cover a signal-killed parent; this can.
 *  - A stdout `error` (EPIPE: the parent closed its read end) exits 1.
 * This module — not the shell — decides which timers may hold the process open: the
 * stagger sleep and the grace exit are `keepAlive: true` (nothing else is running during
 * an idle stagger, so an unref'd timer would let the event loop drain and the process
 * exit silently mid-wait); the ppid poll is `keepAlive: false` so a background poll never
 * keeps a finished worker alive. See `schedule`'s doc comment below.
 *
 * A finished run never waits for the event loop to drain: `exitWhenFlushed` (below) ends the
 * process once stdout and stderr have flushed. Other code's timers would otherwise decide when
 * the worker ends, and the scraper library leaves them behind (DECISIONS #132).
 *
 * `reportSpawnedChildren` (below) is the one thing here that is not a guard of this process: it
 * tells the server the pid of every child the worker spawns. Puppeteer launches Chromium
 * DETACHED, as the leader of a process group of its own, so the server's kill of the worker's
 * group never reaches it, and a SIGKILLed worker runs none of Puppeteer's own cleanup. With the
 * pid, the server can kill that group itself when the worker closes (DECISIONS #84).
 */
import diagnosticsChannel from 'node:diagnostics_channel';
import { workerRecordLine } from './log-file.js';
import type { SyncEvent, WorkerChildReport } from './sync-events.js';

/** How long a cancelled run may keep going (finishing a write) before the worker force-exits. */
export const CANCEL_GRACE_MS = 1500;
/** How often the parent pid is re-read. */
export const PPID_POLL_MS = 2000;
/** How long `die()` waits for its stderr line to flush before exiting regardless. */
export const DIE_FLUSH_MS = 500;
/** The conventional "terminated by SIGINT" exit status. */
export const EXIT_CANCELLED = 130;

export interface WorkerTimer {
  clear(): void;
}

export interface WorkerGuardDeps {
  proc: {
    on(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
    on(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
    on(event: 'uncaughtException', listener: (error: Error) => void): unknown;
    exit(code: number): void;
  };
  stdout: { on(event: 'error', listener: (error: Error) => void): unknown };
  getPpid(): number;
  /**
   * Write one diagnostic line; call `flushed` once it has reached the OS (or failed). The
   * spawned worker's stderr is a pipe, and a pipe write is ASYNCHRONOUS on macOS and
   * Linux while `process.exit` drops pending stdio — so `die()` exits on this callback (or after
   * `DIE_FLUSH_MS` regardless), never right after the write, or the one line saying why
   * the worker died could be the line that is lost.
   */
  writeStderr(line: string, flushed?: () => void): void;
  /**
   * One-shot timer. `keepAlive` says whether it may hold the process open — the module
   * header says which timers are which and why; `nodeSchedule` below is the real one.
   */
  schedule(cb: () => void, ms: number, opts: { keepAlive: boolean }): WorkerTimer;
  /** The raw (already-redacting) event emitter; `installWorkerGuards` returns a wrapped one. */
  emit(event: SyncEvent): void;
}

/** The production `schedule`: a Node timer, ref'd or unref'd per `keepAlive`. */
export function nodeSchedule(
  cb: () => void,
  ms: number,
  opts: { keepAlive: boolean }
): WorkerTimer {
  const timer = setTimeout(cb, ms);
  if (!opts.keepAlive) timer.unref();
  return { clear: () => clearTimeout(timer) };
}

export interface WorkerGuards {
  /** Emit through THIS so the guards know which accounts are in flight. */
  emit(event: SyncEvent): void;
  isCancelled(): boolean;
  /**
   * Resolves after `ms`, or immediately once cancelled. Several can be pending at once (each
   * bank's lane pauses on its own, DECISIONS #102), and a cancel wakes them all.
   */
  sleep(ms: number): Promise<void>;
  /** The run completed on its own — disarm the forced exit and stop the ppid poll. */
  finished(): void;
}

/** The stderr line of a worker that is ending on `error`: where it surfaced, its stack, its causes. */
export function workerCrashLine(
  origin: 'unhandledRejection' | 'uncaughtException' | 'stdout' | 'main',
  what: string,
  error: unknown
): string {
  return workerRecordLine('worker.crashed', {
    msg: what,
    error,
    code: 'WORKER_CRASHED',
    attrs: { origin },
  });
}

export function installWorkerGuards(deps: WorkerGuardDeps): WorkerGuards {
  let cancelled = false;
  let finished = false;
  // Every bank syncs at once (DECISIONS #102), so several accounts can be in flight, and several
  // banks can be pausing, at the same time.
  const inFlight = new Set<string>();
  let graceTimer: WorkerTimer | null = null;
  let ppidTimer: WorkerTimer | null = null;
  const sleepers = new Set<() => void>();
  const initialPpid = deps.getPpid();

  const die = (code: number, line: string): void => {
    let exited = false;
    let fallback: WorkerTimer | null = null;
    const exit = (): void => {
      if (exited) return;
      exited = true;
      fallback?.clear();
      deps.proc.exit(code);
    };
    deps.writeStderr(line, exit);
    // keepAlive: true — the exit is the last thing running; DIE_FLUSH_MS is the belt for a
    // flush callback that never comes (stderr already closed).
    if (!exited) fallback = deps.schedule(exit, DIE_FLUSH_MS, { keepAlive: true });
  };

  const cancel = (why: string): void => {
    if (cancelled) return;
    cancelled = true;
    deps.writeStderr(
      workerRecordLine('worker.stopping', {
        msg: `[sync-cli] ${why} — stopping when the current work allows, or within ${CANCEL_GRACE_MS} ms`,
        attrs: { reason: why },
      })
    );
    for (const wake of [...sleepers]) wake();
    if (finished) return;
    // keepAlive: true — the forced exit must outlive an otherwise-idle event loop.
    graceTimer = deps.schedule(
      () => {
        // Re-checked on purpose: `finished()` clears this timer, but the `schedule`
        // contract only promises that for a callback not yet due — a late fire is a no-op.
        if (finished) return;
        // process.exit() can drop a pending stdout write, so this event is best-effort —
        // never load-bearing: the web side already folded its own `cancelled` the moment
        // it sent SIGTERM (`cancelJob`).
        // The reducer folds a `cancelled` through every account still running, whichever one
        // it names; this names the one in flight longest.
        const [oldest = ''] = inFlight;
        deps.emit({ v: 1, accountId: oldest, type: 'cancelled' });
        die(
          EXIT_CANCELLED,
          workerRecordLine('worker.forced_exit', {
            msg: `[sync-cli] cancelled: forced exit after ${CANCEL_GRACE_MS} ms`,
            attrs: { graceMs: CANCEL_GRACE_MS },
          })
        );
      },
      CANCEL_GRACE_MS,
      { keepAlive: true }
    );
  };

  const pollPpid = (): void => {
    // The grace exit or finished() ends the process either way, so a cancelled worker
    // (whether from a signal or from this same poll noticing the parent died) has no
    // reason to keep re-arming.
    if (finished || cancelled) return;
    if (deps.getPpid() !== initialPpid) {
      cancel('parent process died');
      return;
    }
    // keepAlive: false — a background poll never keeps a finished worker alive.
    ppidTimer = deps.schedule(pollPpid, PPID_POLL_MS, { keepAlive: false });
  };

  deps.proc.on('SIGINT', () => cancel('received SIGINT'));
  deps.proc.on('SIGTERM', () => cancel('received SIGTERM'));
  deps.proc.on('unhandledRejection', (reason) =>
    die(1, workerCrashLine('unhandledRejection', '[sync-cli] unhandled rejection', reason))
  );
  deps.proc.on('uncaughtException', (error) =>
    die(1, workerCrashLine('uncaughtException', '[sync-cli] uncaught exception', error))
  );
  deps.stdout.on('error', (error) =>
    die(1, workerCrashLine('stdout', '[sync-cli] stdout closed, nobody is reading events', error))
  );
  ppidTimer = deps.schedule(pollPpid, PPID_POLL_MS, { keepAlive: false });

  return {
    emit(event): void {
      if (event.type === 'phase') inFlight.add(event.accountId);
      else if (event.type === 'account-done' || event.type === 'account-error') {
        inFlight.delete(event.accountId);
      }
      deps.emit(event);
    },
    isCancelled: () => cancelled,
    sleep(ms): Promise<void> {
      if (cancelled) return Promise.resolve();
      return new Promise((resolve) => {
        // Ends the sleep once, whether its timer fires or a cancel wakes it.
        const wake = (): void => {
          timer.clear();
          sleepers.delete(wake);
          resolve();
        };
        // keepAlive: true — the stagger wait is the only thing running (stdin has ended).
        const timer = deps.schedule(wake, ms, { keepAlive: true });
        sleepers.add(wake);
      });
    },
    finished(): void {
      finished = true;
      graceTimer?.clear();
      ppidTimer?.clear();
    },
  };
}

/** The part of `process.stdout` / `process.stderr` that `exitWhenFlushed` uses. */
export interface OutputStream {
  write(chunk: string, callback: (error?: Error | null) => void): unknown;
}

/**
 * End the worker with `code` once every line it wrote to `streams` has left the process
 * (DECISIONS #132). The worker calls this when its run is done instead of returning from `main`
 * and letting the event loop drain. A drain waits for every timer still armed anywhere in the
 * process, and the scraper library leaves its timers armed: each `waitUntil` timeout runs to the
 * end after the wait succeeded (120 s after a Hapoalim sign-in), and a wait that timed out keeps
 * polling. Each such timer kept a finished worker alive, and a job is busy until its worker has
 * closed (DECISIONS #76).
 *
 * `process.exit` drops output still queued: a pipe write is asynchronous on macOS and Linux. So
 * each stream gets an empty write first, and the process exits from the callbacks. A stream writes
 * in order, so an empty write's callback comes after every earlier write on it has reached the OS.
 * A callback that reports an error (the reader is gone) still counts as done. There is no fallback
 * timer: exiting with lines still queued would lose them, and the server keeps reading until the
 * worker closes.
 */
export function exitWhenFlushed(
  code: number,
  deps: { streams: readonly OutputStream[]; exit(code: number): void }
): void {
  let waiting = deps.streams.length;
  let exited = false;
  const flushed = (): void => {
    waiting -= 1;
    if (waiting > 0 || exited) return;
    exited = true;
    deps.exit(code);
  };
  if (waiting === 0) {
    deps.exit(code);
    return;
  }
  for (const stream of deps.streams) stream.write('', flushed);
}

/** The part of a `ChildProcess` the reporter uses: Node sets `pid` before it emits `'spawn'`. */
export interface SpawnedChild {
  readonly pid?: number | undefined;
  once(event: 'spawn' | 'exit', listener: () => void): unknown;
}

/**
 * The per-child handler for `nodeChildProcesses`: report `child-spawned` with the child's pid once
 * it has started, and `child-exited` when it ends. The server SIGKILLs the process group of every
 * child still reported running when the worker closes (DECISIONS #84). In practice the one child
 * is Chromium, which Puppeteer starts detached, as a group leader. A spawn that fails (an
 * `'error'`, never a `'spawn'`) reports nothing.
 */
export function reportSpawnedChildren(
  emit: (report: WorkerChildReport) => void
): (child: SpawnedChild) => void {
  return (child) => {
    child.once('spawn', () => {
      const pid = child.pid;
      if (pid === undefined) return;
      emit({ v: 1, type: 'child-spawned', pid });
      child.once('exit', () => emit({ v: 1, type: 'child-exited', pid }));
    });
  };
}

/** Node's built-in channel that publishes each `ChildProcess` as it is constructed. */
const CHILD_PROCESS_CHANNEL = 'child_process';

/**
 * The production `subscribe`: Node's `child_process` diagnostics channel. It publishes every
 * `ChildProcess` (`spawn`, `exec`, `execFile`, `fork`) as it is constructed, before it has a pid,
 * whichever library spawns it; the `*Sync` calls are not published and leave no process behind.
 * Node marks its built-in channels as not yet stable, so `src/ci/worker-spawn.test.ts` pins this
 * against the real worker and the real Puppeteer launch.
 */
export function nodeChildProcesses(onChild: (child: SpawnedChild) => void): () => void {
  const listener = (message: unknown): void => {
    onChild((message as { process: SpawnedChild }).process);
  };
  diagnosticsChannel.subscribe(CHILD_PROCESS_CHANNEL, listener);
  return () => {
    diagnosticsChannel.unsubscribe(CHILD_PROCESS_CHANNEL, listener);
  };
}
