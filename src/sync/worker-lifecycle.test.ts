import { jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import {
  exitWhenFlushed,
  installWorkerGuards,
  nodeSchedule,
  nodeChildProcesses,
  reportSpawnedChildren,
  type SpawnedChild,
  CANCEL_GRACE_MS,
  DIE_FLUSH_MS,
  PPID_POLL_MS,
  EXIT_CANCELLED,
  type WorkerGuardDeps,
} from './worker-lifecycle.js';
import { clearRegisteredSecretValues, registerSecretValues } from './redact.js';
import type { SyncEvent, WorkerChildReport } from './sync-events.js';
import { itemAt, workerRecordOf } from './test-support/index.js';

/** A fake process/stdout pair plus a manual timer queue — nothing here touches the real `process`. */
function harness(over: Partial<WorkerGuardDeps> = {}) {
  const proc = new EventEmitter();
  const stdout = new EventEmitter();
  const exits: number[] = [];
  const stderr: string[] = [];
  const emitted: SyncEvent[] = [];
  const timers: { cb: () => void; ms: number; keepAlive: boolean | undefined; cleared: boolean }[] =
    [];
  let ppid = 1000;
  const deps: WorkerGuardDeps = {
    proc: {
      on: (event, listener) => proc.on(event, listener),
      exit: (code) => {
        exits.push(code);
      },
    },
    stdout: { on: (event, listener) => stdout.on(event, listener) },
    getPpid: () => ppid,
    // The default fake flushes synchronously (a TTY); the die() tests override it with a
    // deferred flush to model a pipe.
    writeStderr: (line, flushed) => {
      stderr.push(line);
      flushed?.();
    },
    schedule: (cb, ms, opts) => {
      const timer = { cb, ms, keepAlive: opts?.keepAlive, cleared: false };
      timers.push(timer);
      return {
        clear: () => {
          timer.cleared = true;
        },
      };
    },
    emit: (event) => emitted.push(event),
    ...over,
  };
  const guards = installWorkerGuards(deps);
  /** Fire every pending, uncleared timer of exactly `ms` once (a timer re-armed by its own callback is left pending). */
  const fire = (ms: number) => {
    for (const t of timers.splice(0)) {
      if (t.cleared) continue;
      if (t.ms === ms) t.cb();
      else timers.push(t);
    }
  };
  return {
    guards,
    proc,
    stdout,
    exits,
    stderr,
    emitted,
    timers,
    fire,
    setPpid: (p: number) => {
      ppid = p;
    },
  };
}

afterEach(() => clearRegisteredSecretValues());

describe('installWorkerGuards — cancellation', () => {
  it.each(['SIGINT', 'SIGTERM'] as const)('%s flips isCancelled()', (signal) => {
    const h = harness();
    expect(h.guards.isCancelled()).toBe(false);
    h.proc.emit(signal);
    expect(h.guards.isCancelled()).toBe(true);
  });

  it('sleep() resolves early on a signal instead of waiting out the stagger', async () => {
    const h = harness();
    let resolved = false;
    const p = h.guards.sleep(45_000).then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);

    h.proc.emit('SIGTERM');
    await p;

    expect(resolved).toBe(true);
    expect(h.timers.some((t) => t.ms === 45_000 && !t.cleared)).toBe(false); // the sleep timer was cleared
  });

  it('sleep() after cancellation resolves immediately', async () => {
    const h = harness();
    h.proc.emit('SIGTERM');
    await h.guards.sleep(45_000);
    expect(h.timers.filter((t) => t.ms === 45_000)).toHaveLength(0);
  });

  it(`a signal arms a ${CANCEL_GRACE_MS} ms grace timer: if the run has not finished by then, emits cancelled for the in-flight account and exits 130`, () => {
    const h = harness();
    h.guards.emit({ v: 1, accountId: 'acct-2', type: 'phase', phase: 'fetch' }); // acct-2 is in flight
    h.proc.emit('SIGTERM');
    expect(h.exits).toEqual([]);

    h.fire(CANCEL_GRACE_MS);

    expect(h.emitted.at(-1)).toEqual({ v: 1, accountId: 'acct-2', type: 'cancelled' });
    expect(h.exits).toEqual([EXIT_CANCELLED]);
  });

  it('finished() before the grace period disarms the forced exit', () => {
    const h = harness();
    h.proc.emit('SIGTERM');
    h.guards.finished();

    expect(h.timers.find((t) => t.ms === CANCEL_GRACE_MS)?.cleared).toBe(true);
    h.fire(CANCEL_GRACE_MS);

    expect(h.exits).toEqual([]);
    expect(h.emitted.filter((e) => e.type === 'cancelled')).toEqual([]);
  });

  it('the in-flight account clears on account-done / account-error, so a later forced exit names nobody', () => {
    const h = harness();
    h.guards.emit({ v: 1, accountId: 'acct-1', type: 'phase', phase: 'connect' });
    h.guards.emit({ v: 1, accountId: 'acct-1', type: 'account-done' });
    h.proc.emit('SIGTERM');

    h.fire(CANCEL_GRACE_MS);

    expect(h.emitted.at(-1)).toEqual({ v: 1, accountId: '', type: 'cancelled' });
  });

  // Every bank syncs at once (DECISIONS #102), so two banks can pause, and be in flight, together.
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  it('two sleeps at once (two banks pausing): a signal wakes both', async () => {
    const h = harness();
    const woke: string[] = [];
    void h.guards.sleep(45_000).then(() => woke.push('first'));
    void h.guards.sleep(45_000).then(() => woke.push('second'));

    h.proc.emit('SIGTERM');
    await settle();

    expect(woke.sort()).toEqual(['first', 'second']);
    expect(h.timers.some((t) => t.ms === 45_000 && !t.cleared)).toBe(false);
  });

  it('one sleep ending on its own leaves the other one wakeable by a signal', async () => {
    const h = harness();
    let longWoke = false;
    const short = h.guards.sleep(1_000);
    void h.guards.sleep(45_000).then(() => {
      longWoke = true;
    });

    h.fire(1_000);
    await short;
    h.proc.emit('SIGTERM');
    await settle();

    expect(longWoke).toBe(true);
  });

  it('with two accounts in flight, a forced exit names the one still in flight after the other finished', () => {
    const h = harness();
    h.guards.emit({ v: 1, accountId: 'isracard-1', type: 'phase', phase: 'fetch' });
    h.guards.emit({ v: 1, accountId: 'visa-1', type: 'phase', phase: 'fetch' });
    h.guards.emit({ v: 1, accountId: 'visa-1', type: 'account-done' });
    h.proc.emit('SIGTERM');

    h.fire(CANCEL_GRACE_MS);

    expect(h.emitted.at(-1)).toEqual({ v: 1, accountId: 'isracard-1', type: 'cancelled' });
  });

  it('a second signal after the first neither arms a second grace timer nor writes a second stderr line', () => {
    const h = harness();
    h.proc.emit('SIGTERM');
    h.proc.emit('SIGINT');

    expect(h.stderr).toHaveLength(1);
    expect(h.timers.filter((t) => t.ms === CANCEL_GRACE_MS)).toHaveLength(1);
  });
});

describe('installWorkerGuards — crashes', () => {
  it.each([
    [
      'unhandledRejection',
      (proc: EventEmitter) =>
        proc.emit('unhandledRejection', new Error('boom SENTINEL_WORKER_SECRET')),
    ],
    [
      'uncaughtException',
      (proc: EventEmitter) =>
        proc.emit('uncaughtException', new Error('boom SENTINEL_WORKER_SECRET')),
    ],
  ] as const)('%s → one redacted stderr line, exit 1, nothing on stdout', (_name, trigger) => {
    registerSecretValues(['SENTINEL_WORKER_SECRET']);
    const h = harness();

    trigger(h.proc);

    expect(h.exits).toEqual([1]);
    expect(h.stderr).toHaveLength(1);
    expect(h.stderr[0]).toContain('boom');
    expect(h.stderr[0]).not.toContain('SENTINEL_WORKER_SECRET');
    expect(h.emitted).toEqual([]);
  });

  it('a non-Error rejection reason is stringified, redacted, and still exits 1', () => {
    const h = harness();
    h.proc.emit('unhandledRejection', 'plain string reason');
    expect(h.exits).toEqual([1]);
    expect(h.stderr[0]).toContain('plain string reason');
  });

  it('a stdout error (EPIPE — the parent closed its read end) exits 1', () => {
    const h = harness();
    h.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    expect(h.exits).toEqual([1]);
    expect(h.stderr[0]).toContain('EPIPE');
  });

  describe('the crash line reaches the OS before the exit (a pipe write is async)', () => {
    /** A stderr whose flush the test controls — the spawned worker writes to a pipe, not a TTY. */
    const pipeHarness = () => {
      let flush: (() => void) | undefined;
      const h = harness({
        writeStderr: (line, flushed) => {
          h.stderr.push(line);
          flush = flushed;
        },
      });
      return { h, flush: () => flush?.() };
    };

    it('die() exits on the flush callback, not right after the write', () => {
      const { h, flush } = pipeHarness();
      h.proc.emit('uncaughtException', new Error('boom'));

      expect(h.stderr).toHaveLength(1);
      expect(h.exits).toEqual([]); // the line is still in the pipe buffer
      const fallback = h.timers.filter((t) => t.ms === DIE_FLUSH_MS);
      expect(fallback).toHaveLength(1);
      expect(fallback[0]?.keepAlive).toBe(true); // the exit must outlive an idle loop

      flush();
      expect(h.exits).toEqual([1]);
      expect(fallback[0]?.cleared).toBe(true);
    });

    it(`die() exits after ${DIE_FLUSH_MS} ms regardless when the flush callback never comes, and never exits twice`, () => {
      const { h, flush } = pipeHarness();
      h.proc.emit('unhandledRejection', new Error('boom'));
      expect(h.exits).toEqual([]);

      h.fire(DIE_FLUSH_MS);
      expect(h.exits).toEqual([1]);

      flush(); // a late flush after the fallback exit is a no-op
      expect(h.exits).toEqual([1]);
    });
  });
});

describe('installWorkerGuards — parent death', () => {
  it(`polls the ppid every ${PPID_POLL_MS} ms; a changed ppid cancels the run and, after the grace period, exits 130`, () => {
    const h = harness();
    expect(h.timers.filter((t) => t.ms === PPID_POLL_MS)).toHaveLength(1);

    h.fire(PPID_POLL_MS); // parent alive → re-armed
    expect(h.guards.isCancelled()).toBe(false);
    expect(h.timers.filter((t) => t.ms === PPID_POLL_MS && !t.cleared)).toHaveLength(1);

    h.setPpid(1); // re-parented to launchd/init
    h.fire(PPID_POLL_MS);

    expect(h.guards.isCancelled()).toBe(true);
    expect(h.stderr.some((l) => l.includes('parent'))).toBe(true);
    h.fire(CANCEL_GRACE_MS);
    expect(h.exits).toEqual([EXIT_CANCELLED]);
  });

  it('finished() stops the ppid poll so the process can exit on its own', () => {
    const h = harness();
    h.guards.finished();
    h.fire(PPID_POLL_MS);
    expect(h.timers.filter((t) => t.ms === PPID_POLL_MS && !t.cleared)).toHaveLength(0);
  });

  it('a signal cancel stops the ppid poll from re-arming', () => {
    const h = harness();
    h.proc.emit('SIGTERM');
    h.fire(PPID_POLL_MS);
    expect(h.timers.filter((t) => t.ms === PPID_POLL_MS && !t.cleared)).toHaveLength(0);
  });
});

describe('installWorkerGuards — which timers hold the process open', () => {
  it('the stagger sleep and the grace exit are keepAlive; the ppid poll is not', () => {
    const h = harness();
    void h.guards.sleep(45_000);
    h.proc.emit('SIGTERM');
    const byMs = (ms: number) => h.timers.find((t) => t.ms === ms);
    expect(byMs(45_000)?.keepAlive).toBe(true);
    expect(byMs(CANCEL_GRACE_MS)?.keepAlive).toBe(true);
    expect(byMs(PPID_POLL_MS)?.keepAlive).toBe(false);
  });
});

describe('nodeSchedule (the real timers)', () => {
  it('keepAlive: true keeps its ref; keepAlive: false unrefs — a ref-less timer cannot hold the worker open through a stagger', () => {
    const spy = jest.spyOn(global, 'setTimeout');
    const alive = nodeSchedule(() => {}, 10_000, { keepAlive: true });
    const poll = nodeSchedule(() => {}, 10_000, { keepAlive: false });
    const handles = spy.mock.results.map((r) => r.value as NodeJS.Timeout);
    expect(handles[0]?.hasRef()).toBe(true);
    expect(handles[1]?.hasRef()).toBe(false);
    alive.clear();
    poll.clear();
    spy.mockRestore();
  });
});

/** A fake output stream whose writes complete only when the test says so, as a full pipe's do. */
function deferredStream(): {
  write(chunk: string, callback: (error?: Error | null) => void): boolean;
  chunks: string[];
  /** Complete the oldest pending write, with `error` if given. */
  flush(error?: Error): void;
} {
  const pending: Array<(error?: Error | null) => void> = [];
  const chunks: string[] = [];
  return {
    write(chunk, callback) {
      chunks.push(chunk);
      pending.push(callback);
      return false;
    },
    chunks,
    flush(error) {
      pending.shift()?.(error ?? null);
    },
  };
}

describe('exitWhenFlushed — a finished run ends once its output has left (DECISIONS #132)', () => {
  it('exits with the code only after every stream has flushed, writing nothing visible', () => {
    const stdout = deferredStream();
    const stderr = deferredStream();
    const exits: number[] = [];
    exitWhenFlushed(0, { streams: [stdout, stderr], exit: (code) => exits.push(code) });

    expect([stdout.chunks, stderr.chunks]).toEqual([[''], ['']]);
    expect(exits).toEqual([]); // both still queued
    stderr.flush();
    expect(exits).toEqual([]); // stdout still queued: its events must not be cut
    stdout.flush();
    expect(exits).toEqual([0]);
  });

  it('a stream whose reader is gone (the write fails) still counts as flushed', () => {
    const stdout = deferredStream();
    const exits: number[] = [];
    exitWhenFlushed(1, { streams: [stdout], exit: (code) => exits.push(code) });

    stdout.flush(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    expect(exits).toEqual([1]);
  });

  it('exits once, even if a stream calls back twice', () => {
    const twice = {
      write: (_chunk: string, callback: (error?: Error | null) => void): boolean => {
        callback();
        callback();
        return true;
      },
    };
    const exits: number[] = [];
    exitWhenFlushed(0, { streams: [twice], exit: (code) => exits.push(code) });
    expect(exits).toEqual([0]);
  });

  it('with no stream to wait for, exits at once', () => {
    const exits: number[] = [];
    exitWhenFlushed(0, { streams: [], exit: (code) => exits.push(code) });
    expect(exits).toEqual([0]);
  });
});

/** A fake `ChildProcess`: an emitter whose pid appears on 'spawn', as Node's does. */
function fakeChild(): SpawnedChild & EventEmitter & { pid: number | undefined } {
  return Object.assign(new EventEmitter(), { pid: undefined as number | undefined });
}

describe('reportSpawnedChildren — the worker tells the server about every process it starts', () => {
  it('reports a child once it has a pid, and again when it exits', () => {
    const reports: WorkerChildReport[] = [];
    const onChild = reportSpawnedChildren((report) => reports.push(report));
    const child = fakeChild();
    onChild(child);
    expect(reports).toEqual([]); // published before the spawn: no pid yet

    child.pid = 4321;
    child.emit('spawn');
    expect(reports).toEqual([{ v: 1, type: 'child-spawned', pid: 4321 }]);

    child.emit('exit', 0, null);
    expect(reports).toEqual([
      { v: 1, type: 'child-spawned', pid: 4321 },
      { v: 1, type: 'child-exited', pid: 4321 },
    ]);
  });

  it('a child whose spawn failed (an error, never a spawn) is never reported', () => {
    const reports: WorkerChildReport[] = [];
    const child = fakeChild();
    child.on('error', () => undefined); // the spawner's own handler, as Puppeteer's is
    reportSpawnedChildren((report) => reports.push(report))(child);
    child.emit('error', new Error('spawn ENOENT'));
    child.emit('exit', -2, null);
    expect(reports).toEqual([]);
  });
});

describe('nodeChildProcesses (the real diagnostics channel)', () => {
  it('hands over every ChildProcess this process spawns, and stops after the unsubscribe', async () => {
    const seen: SpawnedChild[] = [];
    const exited = (c: ReturnType<typeof spawn>): Promise<unknown> =>
      new Promise((resolve) => c.once('exit', resolve));
    const stop = nodeChildProcesses((child) => seen.push(child));
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' }); // published synchronously
    stop();
    const after = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await Promise.all([exited(child), exited(after)]);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(child);
    expect(seen[0]?.pid).toBe(child.pid);
  });
});

describe('what the guards log (DECISIONS #173)', () => {
  it.each([
    ['unhandledRejection', 'unhandledRejection'],
    ['uncaughtException', 'uncaughtException'],
  ])('an %s keeps its stack and its cause, which one line of text would lose', (event, origin) => {
    const h = harness();
    h.proc.emit(event, new Error('boom', { cause: new Error('the reason') }));
    const record = workerRecordOf(itemAt(h.stderr, 0));
    expect(record).toMatchObject({
      event: 'worker.crashed',
      attrs: { origin },
      error: { code: 'WORKER_CRASHED', message: 'boom', causes: [{ message: 'the reason' }] },
    });
    expect(record?.error?.stack).toContain('worker-lifecycle.test');
  });

  it('a closed stdout is a crash of its own kind', () => {
    const h = harness();
    h.stdout.emit('error', new Error('write EPIPE'));
    expect(workerRecordOf(itemAt(h.stderr, 0))?.attrs).toEqual({ origin: 'stdout' });
  });

  it('a cancel says why it came, and a forced exit that the step did not end in time', () => {
    const h = harness();
    h.proc.emit('SIGTERM');
    h.fire(CANCEL_GRACE_MS);
    expect(h.stderr.map(workerRecordOf)).toMatchObject([
      { event: 'worker.stopping', attrs: { reason: 'received SIGTERM' } },
      { event: 'worker.forced_exit', attrs: { graceMs: CANCEL_GRACE_MS } },
    ]);
  });
});
