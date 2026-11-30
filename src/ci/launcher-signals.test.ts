import { afterEach, describe, expect, it } from '@jest/globals';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The `npm run app` command line, and what it does to signals (DECISIONS #83).
 *
 * The launcher (`scripts/app.ts`) owns `next start` (not detached) and forwards SIGINT/SIGTERM
 * to it. Run under the `tsx` CLI, the process the command starts is a supervisor, not the
 * launcher: it relays a signal to the launcher, re-sends it when the launcher has not answered
 * within 30 ms, and SIGKILLs it 30 ms later (tsx 4.23.15, `relaySignalToChild`). A launcher
 * that is busy or descheduled for that long dies before it forwards, and `next start` keeps
 * serving the port on its own, credentials in memory. So the script must run the launcher as
 * `node --import tsx`: one process, the launcher itself.
 *
 * These tests take the command line from the root `package.json`, as npm runs it (from the
 * repository root, `node_modules/.bin` on PATH), and run either the real launcher with `--help`
 * or `src/launcher/test-support/signal-fixture.ts` in its place: a stand-in launcher that spawns
 * a stand-in server and hands it to the launcher's own `forwardSignalsAndExit`. Signals go to
 * the started process ALONE, never its group, as `kill <pid>` sends them. A terminal's Ctrl-C
 * reaches the whole group, server included, so that case hides the bug.
 *
 * Nothing here reaches port 3141, builds, opens a browser or calls `op`: the fixture has no port,
 * and PATH holds only `node_modules/.bin` and Node's own directory, so even a launcher that
 * ignored `--help` could not run `open` or `npm`.
 *
 * Repo root = `process.cwd()` (as in the other `src/ci` tests).
 */

const ROOT = process.cwd();
const LAUNCHER = 'scripts/app.ts';
const FIXTURE = 'src/launcher/test-support/signal-fixture.ts';

const ENV = {
  PATH: [path.join(ROOT, 'node_modules', '.bin'), path.dirname(process.execPath)].join(
    path.delimiter
  ),
};

/** Covers tsx's first transform of the fixture on a cold cache and a loaded CI runner. */
const READY_MS = 15_000;
const EXIT_MS = 10_000;
/**
 * How long the launcher stays frozen: well past the tsx relay's 60 ms before its SIGKILL. Only
 * the red run (the old command) needs that margin. The pass does not depend on any timing: a
 * frozen launcher keeps the SIGTERM pending and handles it whenever SIGCONT resumes it.
 */
const LATE_MS = 300;
const TEST_TIMEOUT_MS = READY_MS + EXIT_MS + 5_000;

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The `app` script, split into words. It is one plain command: no shell syntax to honour. */
function appCommand(): string[] {
  const parsed = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  const script = parsed.scripts?.app ?? '';
  if (!/^[\w ./=@-]+$/.test(script)) throw new Error(`not a plain command: ${script}`);
  return script.trim().split(/\s+/);
}

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface Launched {
  pid: number;
  /** stdout and stderr so far. */
  output(): string;
  /** The started process's exit. Its pipes may stay open after it: an orphan holds them. */
  exited: Promise<Exit>;
  /** Every holder of its pipes has exited, so `output()` is complete. */
  closed: Promise<void>;
}

/** Process groups started by the running test; SIGKILLed in `afterEach` whatever happened. */
const groups: number[] = [];

/** Runs the `app` command line with `script` in place of the launcher. */
function launch(script: string, extraArgs: string[] = []): Launched {
  const words = appCommand();
  if (words.filter((word) => word === LAUNCHER).length !== 1) {
    throw new Error(`the app script does not name ${LAUNCHER} exactly once: ${words.join(' ')}`);
  }
  const [command = '', ...args] = words.map((word) => (word === LAUNCHER ? script : word));
  const child = spawn(command, [...args, ...extraArgs], {
    cwd: ROOT,
    env: ENV,
    detached: true, // its own process group, so cleanup reaches an orphaned server too
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (child.pid === undefined) throw new Error(`could not start ${command}`);
  groups.push(child.pid);
  let text = '';
  child.stdout?.on('data', (chunk: Buffer) => (text += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (text += chunk.toString()));
  return {
    pid: child.pid,
    output: () => text,
    exited: new Promise((resolve) =>
      child.once('exit', (code, signal) => resolve({ code, signal }))
    ),
    closed: new Promise((resolve) => child.once('close', () => resolve())),
  };
}

async function waitFor(what: string, done: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleepMs(20);
  }
}

async function within<T>(what: string, promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const READY = /server ready (\d+) (\d+)/;

/** The stand-in server's pid and its parent's, once its signal handlers are in place. */
async function serverReady(launched: Launched): Promise<{ pid: number; ppid: number }> {
  await waitFor('the stand-in server', () => READY.test(launched.output()), READY_MS);
  const [, pid, ppid] = READY.exec(launched.output()) ?? [];
  return { pid: Number(pid), ppid: Number(ppid) };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function signalIfAlive(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone.
  }
}

/** What a signal to the launcher led to. A launcher that forwarded it: exit 0, server gone. */
async function outcome(
  launched: Launched,
  server: { pid: number },
  signal: NodeJS.Signals
): Promise<{ exit: Exit; forwarded: boolean; serverAlive: boolean }> {
  const exit = await within('the launcher to exit', launched.exited, EXIT_MS);
  return {
    exit,
    forwarded: launched.output().includes(`server got ${signal}`),
    serverAlive: isAlive(server.pid),
  };
}

const FORWARDED = { exit: { code: 0, signal: null }, forwarded: true, serverAlive: false };

afterEach(() => {
  for (const pid of groups.splice(0)) signalIfAlive(-pid, 'SIGKILL');
});

describe('the npm run app command line', () => {
  it('runs the launcher as node with the tsx loader, never under the tsx CLI', () => {
    const [command, ...args] = appCommand();

    expect(command).toBe('node');
    expect(args.slice(0, 2)).toEqual(['--import', 'tsx']);
    expect(args.at(-1)).toBe(LAUNCHER);
  });

  it(
    'loads the real launcher and hands it the arguments after the script (--help)',
    async () => {
      const launched = launch(LAUNCHER, ['--help']);

      const exit = await within('the launcher to exit', launched.exited, READY_MS);
      await within('its output', launched.closed, EXIT_MS);

      expect(exit).toEqual({ code: 0, signal: null });
      expect(launched.output()).toContain('Usage: npm run app -- [--build]');
    },
    TEST_TIMEOUT_MS
  );
});

describe('signals sent to the launcher reach the server', () => {
  it(
    'the process the command starts is the server parent, so it is the one that forwards',
    async () => {
      const launched = launch(FIXTURE);

      const server = await serverReady(launched);

      expect(server.ppid).toBe(launched.pid);
    },
    TEST_TIMEOUT_MS
  );

  it.each(['SIGTERM', 'SIGINT'] as const)(
    'a %s to the launcher stops the server, then the launcher exits with its code',
    async (signal) => {
      const launched = launch(FIXTURE);
      const server = await serverReady(launched);

      process.kill(launched.pid, signal);

      expect(await outcome(launched, server, signal)).toEqual(FORWARDED);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'a launcher that answers a SIGTERM late still forwards it before it exits',
    async () => {
      const launched = launch(FIXTURE);
      const server = await serverReady(launched);

      // Freeze the process that owns the server while the signal lands, as a busy or
      // descheduled launcher would be. Under the tsx CLI, the supervisor SIGKILLs it meanwhile.
      process.kill(server.ppid, 'SIGSTOP');
      process.kill(launched.pid, 'SIGTERM');
      await sleepMs(LATE_MS);
      signalIfAlive(server.ppid, 'SIGCONT');

      expect(await outcome(launched, server, 'SIGTERM')).toEqual(FORWARDED);
    },
    TEST_TIMEOUT_MS
  );
});
