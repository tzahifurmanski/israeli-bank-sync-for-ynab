import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEMO_ROOT_MARKER } from '../sync/demo-mode.js';
import { runDemoLauncher, type DemoLauncherDeps } from './demo-launcher.js';
import type { PortState } from './probe.js';

/**
 * `npm run demo`'s lifecycle (DECISIONS #129) with every process faked but the stand-in YNAB and
 * the temporary root real: the build rule, the port rule, the server's environment, readiness,
 * and the shutdown order (wait for the server's workers, close the stand-in, remove the root).
 * `src/ci/demo-launcher.test.ts` runs it as real processes with real signals.
 */

class FakeServer extends EventEmitter {
  pid: number | undefined = 4242;
  readonly kills: NodeJS.Signals[] = [];
  kill(signal: NodeJS.Signals): boolean {
    this.kills.push(signal);
    return true;
  }
}

interface Harness {
  deps: DemoLauncherDeps;
  out: string[];
  err: string[];
  server: FakeServer;
  serverEnvs: Array<Record<string, string>>;
  builds: Array<Record<string, string>>;
  opened: string[];
  proc: EventEmitter;
  alive: Set<number>;
  exited: Promise<number>;
}

let parent: string;
/** Every harness a test made: each one's launcher is stopped after the test. */
const made: Harness[] = [];
let finished = new WeakSet<Harness>();

beforeEach(() => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-launcher-unit-'));
});

afterEach(async () => {
  // A launcher still running (its server never exited) is stopped, so its stand-in YNAB and
  // its tracking timer do not outlive the test.
  for (const h of made.splice(0)) {
    if (finished.has(h) || h.serverEnvs.length === 0) continue;
    h.alive.clear();
    h.server.emit('exit', 0, null);
    await h.exited;
  }
  finished = new WeakSet<Harness>();
  fs.rmSync(parent, { recursive: true, force: true });
});

function harness(
  argv: string[] = ['--root-parent', parent],
  overrides: Omit<Partial<DemoLauncherDeps>, 'build'> & {
    build?: Partial<DemoLauncherDeps['build']>;
  } = {}
): Harness {
  const out: string[] = [];
  const err: string[] = [];
  const server = new FakeServer();
  const serverEnvs: Array<Record<string, string>> = [];
  const builds: Array<Record<string, string>> = [];
  const opened: string[] = [];
  const proc = new EventEmitter();
  const alive = new Set<number>();
  let resolveExit: (code: number) => void = () => undefined;
  const holder: { self?: Harness } = {};
  const exited = new Promise<number>((r) => (resolveExit = r)).then((code) => {
    if (holder.self) finished.add(holder.self);
    return code;
  });
  const { build, ...rest } = overrides;
  const deps: DemoLauncherDeps = {
    argv,
    checkoutRoot: process.cwd(),
    env: { PATH: '/bin', TMPDIR: os.tmpdir(), YNAB_TOKEN_REF: 'op://x/y/z' },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    installNetGuard: () => Promise.resolve({ report: () => ({ allowed: [], refused: [] }) }),
    build: {
      buildIdMtimeMs: () => 2_000,
      newestSourceMtimeMs: () => 1_000,
      hasDemoSupport: () => true,
      probe: (): Promise<PortState> => Promise.resolve({ kind: 'free' }),
      run: (env) => {
        builds.push(env);
      },
      ...build,
    },
    isPortFree: () => Promise.resolve(true),
    freePort: () => Promise.resolve(4555),
    startServer: (_port, env) => {
      serverEnvs.push(env);
      return server;
    },
    serverStatus: () => Promise.resolve({ status: 'ready', demo: true }),
    openBrowser: (url) => opened.push(url),
    listProcesses: () =>
      Promise.resolve([
        { pid: 4242, ppid: 1 },
        { pid: 5000, ppid: 4242 },
      ]),
    isAlive: (pid) => alive.has(pid),
    process: {
      on: (event, listener) => proc.on(event, listener),
      exit: (code) => resolveExit(code),
    },
    sleep: () => new Promise((r) => setTimeout(r, 1)),
    trackEveryMs: 5,
    recreatedRootWatchMs: 20,
    ...rest,
  };
  const self: Harness = { deps, out, err, server, serverEnvs, builds, opened, proc, alive, exited };
  holder.self = self;
  made.push(self);
  return self;
}

/** Wait (real timers) until `done()` holds; fails the test after a second. */
async function until(done: () => boolean): Promise<void> {
  const by = Date.now() + 1000;
  while (!done()) {
    if (Date.now() > by) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 2));
  }
}

const rootOf = (h: Harness): string => {
  const line = h.out.find((l) => l.startsWith('[demo] temporary project root: ')) ?? '';
  return line.slice('[demo] temporary project root: '.length);
};

/** Run the launcher until it is up (or has exited early). */
async function start(h: Harness): Promise<void> {
  await runDemoLauncher(h.deps);
}

describe('arguments', () => {
  it('prints help and exits 0', async () => {
    const h = harness(['--help']);
    await start(h);
    expect(await h.exited).toBe(0);
    expect(h.out[0]).toContain('Usage: npm run demo');
  });

  it('refuses a bad flag with the usage, exit 2', async () => {
    const h = harness(['--port', '3141']);
    await start(h);
    expect(await h.exited).toBe(2);
    expect(h.err[0]).toContain("the app's own port");
  });
});

describe('the build', () => {
  it('builds when there is none, with the build environment, then starts', async () => {
    const h = harness(undefined, { build: { buildIdMtimeMs: () => null } });
    await start(h);
    expect(h.builds).toEqual([
      {
        PATH: '/bin',
        TMPDIR: os.tmpdir(),
        YNAB_TOKEN_REF: 'op://x/y/z',
        NEXT_TELEMETRY_DISABLED: '1',
      },
    ]);
    expect(h.out).toContain('[demo] building the web app (no web build yet)…');
    expect(h.serverEnvs).toHaveLength(1);
  });

  it('stops when the build fails', async () => {
    const h = harness(undefined, {
      build: {
        buildIdMtimeMs: () => null,
        run: () => {
          throw new Error('exit 1');
        },
      },
    });
    await start(h);
    expect(await h.exited).toBe(1);
    expect(h.err).toEqual(['[demo] the web build failed: read its output above.']);
  });

  it('stops when the new build has no demo support', async () => {
    const h = harness(undefined, {
      build: { buildIdMtimeMs: () => null, hasDemoSupport: () => false },
    });
    await start(h);
    expect(await h.exited).toBe(1);
    expect(h.err[0]).toContain('no demo support');
  });

  it('uses a stale build, with one line saying so', async () => {
    const h = harness(undefined, { build: { newestSourceMtimeMs: () => 9_000 } });
    await start(h);
    expect(h.builds).toEqual([]);
    expect(h.err).toEqual([expect.stringContaining('older than the source')]);
  });

  it('refuses an existing build without demo support, and starts nothing', async () => {
    const h = harness(undefined, { build: { hasDemoSupport: () => false } });
    await start(h);
    expect(await h.exited).toBe(1);
    expect(h.serverEnvs).toEqual([]);
  });

  it('probes 3141 and 3151 for --build, and refuses while this app answers', async () => {
    const probed: number[] = [];
    const h = harness(['--build', '--root-parent', parent], {
      build: {
        probe: (port): Promise<PortState> => {
          probed.push(port);
          return Promise.resolve(
            port === 3141 ? { kind: 'this-app', status: 'ready' } : { kind: 'free' }
          );
        },
      },
    });
    await start(h);
    expect(await h.exited).toBe(1);
    expect(probed).toEqual([3141, 3151]);
    expect(h.builds).toEqual([]);
  });

  it('rebuilds on --build when nothing answers', async () => {
    const h = harness(['--build', '--root-parent', parent]);
    await start(h);
    expect(h.builds).toHaveLength(1);
  });
});

describe('the port', () => {
  it('uses 3151 when it is free', async () => {
    const h = harness();
    await start(h);
    expect(h.out).toContain('[demo] ready: http://localhost:3151');
  });

  it('falls back to a free port when 3151 is taken', async () => {
    const h = harness(undefined, { isPortFree: () => Promise.resolve(false) });
    await start(h);
    expect(h.out).toContain('[demo] port 3151 is taken; using 4555.');
    expect(h.opened).toEqual(['http://localhost:4555']);
  });

  it('refuses an explicit port that is taken', async () => {
    const h = harness(['--port', '3965', '--root-parent', parent], {
      isPortFree: () => Promise.resolve(false),
    });
    await start(h);
    expect(await h.exited).toBe(1);
    expect(h.err[0]).toContain('port 3965 is taken');
  });
});

describe('running and stopping', () => {
  it('starts the server on the demo environment, opens the browser, and cleans up on Ctrl-C', async () => {
    const h = harness();
    await start(h);
    const root = rootOf(h);
    const env = h.serverEnvs[0] ?? {};
    expect(env).toMatchObject({
      YNAB_SYNC_DEMO: '1',
      YNAB_SYNC_PROJECT_ROOT: root,
      YNAB_SYNC_FAKE_CREDENTIALS: '1',
    });
    expect(env.YNAB_TOKEN_REF).toBeUndefined();
    expect(env.YNAB_SYNC_DEMO_YNAB_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(h.opened).toEqual(['http://localhost:3151']);
    expect(fs.existsSync(path.join(root, DEMO_ROOT_MARKER))).toBe(true);
    const ynab = await fetch(`${env.YNAB_SYNC_DEMO_YNAB_URL}/v1/budgets/last-used/accounts`);
    expect(ynab.status).toBe(401); // up, and demands the demo token

    h.alive.add(5000); // a worker the server started, still running when Ctrl-C lands
    h.proc.emit('SIGINT');
    await until(() => h.server.kills.length > 0); // after the listing taken at the signal
    expect(h.server.kills).toEqual(['SIGINT']);
    h.server.emit('exit', 130, null);
    await new Promise((r) => setTimeout(r, 30));
    expect(fs.existsSync(root)).toBe(true); // still waiting for the worker
    h.alive.delete(5000);

    expect(await h.exited).toBe(130); // the server's own code: a Ctrl-C is not a success

    expect(fs.existsSync(root)).toBe(false);
    expect(h.out).toContain('[demo] removed the temporary project root.');
    await expect(fetch(`${env.YNAB_SYNC_DEMO_YNAB_URL}/v1/x`)).rejects.toThrow();
  });

  it('with --no-open and --keep: no browser, and the root is kept and named', async () => {
    const h = harness(['--no-open', '--keep', '--root-parent', parent]);
    await start(h);
    const root = rootOf(h);
    expect(h.opened).toEqual([]);
    h.server.emit('exit', 0, null);
    expect(await h.exited).toBe(0);
    expect(fs.existsSync(root)).toBe(true);
    expect(h.out).toContain(`[demo] kept the temporary project root: ${root}`);
  });

  it('says which workers outlived the wait', async () => {
    const h = harness(undefined, { workerWaitMs: 20 });
    await start(h);
    h.alive.add(5000);
    await new Promise((r) => setTimeout(r, 20)); // the tracker records it
    h.server.emit('exit', 1, null);
    expect(await h.exited).toBe(1);
    expect(h.err).toContain('[demo] still running after the server stopped: 5000');
  });

  it('reports a root it could not remove', async () => {
    const h = harness();
    await start(h);
    fs.rmSync(path.join(rootOf(h), DEMO_ROOT_MARKER));
    h.server.emit('exit', 0, null);
    expect(await h.exited).toBe(0);
    expect(h.err.at(-1)).toContain('could not remove');
  });

  it('lists processes without blocking: an asynchronous ps answer is waited for', async () => {
    const h = harness(undefined, {
      workerWaitMs: 20,
      listProcesses: () =>
        new Promise((r) =>
          setTimeout(
            () =>
              r([
                { pid: 4242, ppid: 1 },
                { pid: 5000, ppid: 4242 },
              ]),
            2
          )
        ),
    });
    await start(h);
    h.alive.add(5000);
    await new Promise((r) => setTimeout(r, 30)); // the tracker records it
    h.server.emit('exit', 1, null);
    expect(await h.exited).toBe(1);
    expect(h.err).toContain('[demo] still running after the server stopped: 5000');
    expect(h.err.filter((l) => l.includes('could not list processes'))).toEqual([]);
  });

  it('forgets a worker that has exited, so a reused pid is not waited for', async () => {
    let rows = [
      { pid: 4242, ppid: 1 },
      { pid: 5000, ppid: 4242 },
    ];
    const h = harness(undefined, {
      workerWaitMs: 200,
      listProcesses: () => Promise.resolve(rows),
    });
    await start(h);
    h.alive.add(5000);
    await new Promise((r) => setTimeout(r, 20)); // recorded while it ran
    rows = [{ pid: 4242, ppid: 1 }]; // it exited …
    await new Promise((r) => setTimeout(r, 20)); // … and the next listing says so
    // Its pid now belongs to an unrelated process: alive, but not the server's worker.
    h.server.emit('exit', 0, null);
    const started = Date.now();
    expect(await h.exited).toBe(0);
    expect(Date.now() - started).toBeLessThan(150);
    expect(h.err.some((l) => l.includes('still running'))).toBe(false);
  });

  it('lists the workers at a forwarded signal before the server gets it', async () => {
    let answered = 0;
    const h = harness(undefined, {
      trackEveryMs: 60_000, // no tick between the start and the signal
      // Shortened, but in the real order: the 5 ms `ps` answers well within the signal's wait.
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50))),
      // A `ps` that takes a moment, as the real one does.
      listProcesses: () =>
        new Promise((r) =>
          setTimeout(() => {
            answered += 1;
            r([
              { pid: 4242, ppid: 1 },
              { pid: 5000, ppid: 4242 },
            ]);
          }, 5)
        ),
    });
    const answeredAtKill: number[] = [];
    const kill = h.server.kill.bind(h.server);
    h.server.kill = (signal) => {
      answeredAtKill.push(answered);
      return kill(signal);
    };
    await start(h);
    h.alive.add(5000);
    h.proc.emit('SIGTERM');
    await until(() => h.server.kills.length > 0);
    expect(answeredAtKill).toEqual([1]); // the listing was in before the server got the signal
    h.server.emit('exit', 143, null);
    await new Promise((r) => setTimeout(r, 30));
    expect(fs.existsSync(rootOf(h))).toBe(true); // waiting for the worker listed at the signal
    h.alive.delete(5000);
    expect(await h.exited).toBe(143);
    expect(fs.existsSync(rootOf(h))).toBe(false);
  });

  it('passes a signal on even when ps does not answer', async () => {
    let t = 0;
    const h = harness(undefined, {
      now: () => t,
      sleep: (ms) => {
        t += ms;
        return new Promise((r) => setTimeout(r, 1));
      },
      trackEveryMs: 60_000,
      listProcesses: () => new Promise<never>(() => undefined), // never answers
    });
    await start(h);
    h.proc.emit('SIGINT');
    await until(() => h.server.kills.length > 0);
    expect(h.server.kills).toEqual(['SIGINT']);
  });

  it('removes the root again when a worker it never saw recreates it', async () => {
    const h = harness(undefined, {
      recreatedRootWatchMs: 300,
      listProcesses: () => Promise.resolve([{ pid: 4242, ppid: 1 }]), // the worker is missed
    });
    h.deps.out = (line) => {
      h.out.push(line);
      if (line === '[demo] removed the temporary project root.') {
        // The missed worker's last write, as `writeJsonAtomic` makes it: the directories again.
        setTimeout(() => {
          const late = path.join(rootOf(h), 'data', 'sync-timings');
          fs.mkdirSync(late, { recursive: true });
          fs.writeFileSync(path.join(late, 'late.json'), '{}');
        }, 20);
      }
    };
    await start(h);
    h.server.emit('exit', 1, null); // on its own: no signal, so no listing at the end
    expect(await h.exited).toBe(1);
    expect(fs.existsSync(rootOf(h))).toBe(false);
    expect(h.err).toContain(
      '[demo] a worker wrote into the temporary project root after it was removed; removed it again.'
    );
  });

  it('also watches the root when a worker it saw outlives the wait', async () => {
    const h = harness(undefined, { workerWaitMs: 20, recreatedRootWatchMs: 300 });
    h.deps.out = (line) => {
      h.out.push(line);
      if (line === '[demo] removed the temporary project root.') {
        setTimeout(() => fs.mkdirSync(path.join(rootOf(h), 'data'), { recursive: true }), 20);
      }
    };
    await start(h);
    h.alive.add(5000); // never stops
    h.proc.emit('SIGINT'); // listed at the signal, so only the leftover worker calls for a watch
    await until(() => h.server.kills.length > 0);
    h.server.emit('exit', 130, null);
    expect(await h.exited).toBe(130);
    expect(h.err).toContain('[demo] still running after the server stopped: 5000');
    await new Promise((r) => setTimeout(r, 60)); // past the worker's late write
    expect(fs.existsSync(rootOf(h))).toBe(false);
    expect(h.err).toContain(
      '[demo] a worker wrote into the temporary project root after it was removed; removed it again.'
    );
  });

  it('keeps tracking when ps fails once', async () => {
    let calls = 0;
    const h = harness(undefined, {
      listProcesses: () => {
        calls += 1;
        return Promise.reject(new Error('ps'));
      },
    });
    await start(h);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBeGreaterThan(1);
    expect(h.err.filter((l) => l.includes('could not list processes'))).toHaveLength(1);
    h.server.emit('exit', 0, null);
    expect(await h.exited).toBe(0);
  });

  it('tracks nothing for a server with no pid', async () => {
    const h = harness();
    h.server.pid = undefined;
    await start(h);
    h.server.emit('exit', 0, null);
    expect(await h.exited).toBe(0);
  });

  it('stops a server that answers but is not in demo mode', async () => {
    const h = harness(undefined, {
      serverStatus: () => Promise.resolve({ status: 'ready', bankItemNames: ['Real'] }),
    });
    await start(h);
    expect(h.server.kills).toEqual(['SIGTERM']);
    expect(h.err).toContain('[demo] the server on that port is not in demo mode; stopping it.');
    expect(h.opened).toEqual([]);
    h.server.emit('exit', null, 'SIGTERM');
    expect(await h.exited).toBe(1);
  });

  it('waits through a server that is still starting, and stops one that never answers', async () => {
    let t = 0;
    const answers: unknown[] = [undefined, 'not json', { status: 'loading', demo: true }];
    const h = harness(undefined, {
      now: () => t,
      sleep: () => {
        t += 600;
        return Promise.resolve();
      },
      readyTimeoutMs: 2_000,
      serverStatus: () => Promise.resolve(answers.shift()),
    });
    await start(h);
    expect(h.server.kills).toEqual(['SIGTERM']);
    expect(h.err).toContain('[demo] the server did not answer within 2 s; stopping it.');
  });

  it('cleans up when a signal lands before the server exists', async () => {
    const h = harness();
    h.deps.out = (line) => {
      h.out.push(line);
      if (line.startsWith('[demo] temporary project root: ')) h.proc.emit('SIGTERM');
    };
    await start(h);
    expect(await h.exited).toBe(130);
    expect(h.serverEnvs).toEqual([]);
    expect(fs.existsSync(rootOf(h))).toBe(false);
  });

  it('refuses a root parent outside the OS temp directory before it starts or writes anything', async () => {
    const inCheckout = fs.mkdtempSync(path.join(process.cwd(), 'node_modules', '.demo-parent-'));
    try {
      const h = harness(['--root-parent', inCheckout]);
      await start(h);
      expect(await h.exited).toBe(1);
      expect(h.err[0]).toMatch(/^\[demo\] --root-parent .* is not inside the OS temp directory/);
      expect(h.out.some((l) => l.includes('stand-in YNAB'))).toBe(false);
      expect(fs.readdirSync(inCheckout)).toEqual([]);
    } finally {
      fs.rmSync(inCheckout, { recursive: true, force: true });
    }
  });

  it('refuses a root parent that does not exist', async () => {
    const h = harness(['--root-parent', path.join(parent, 'missing')]);
    await start(h);
    expect(await h.exited).toBe(1);
    expect(h.err[0]).toContain('does not exist');
  });

  it('stops, and closes the stand-in, when the root cannot be made', async () => {
    const locked = fs.mkdtempSync(path.join(parent, 'locked-'));
    fs.chmodSync(locked, 0o500);
    try {
      const h = harness(['--root-parent', locked]);
      await start(h);
      expect(await h.exited).toBe(1);
      expect(h.err[0]).toContain('could not create the temporary project root');
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });

  it('removes the root, and exits 1, when next start cannot be started', async () => {
    const h = harness();
    h.server.pid = undefined;
    await start(h);
    const root = rootOf(h);
    const ynab = h.serverEnvs[0]?.YNAB_SYNC_DEMO_YNAB_URL ?? '';
    h.server.emit('error', Object.assign(new Error('spawn next ENOENT'), { code: 'ENOENT' }));
    expect(await h.exited).toBe(1);
    expect(h.err).toContain('[demo] could not start next start: spawn next ENOENT');
    expect(fs.existsSync(root)).toBe(false);
    await expect(fetch(`${ynab}/v1/x`)).rejects.toThrow(); // the stand-in is closed
  });

  it('removes the root, and exits 1, when starting the server throws', async () => {
    const h = harness(undefined, {
      startServer: () => {
        throw new Error('spawn EINVAL');
      },
    });
    await start(h);
    expect(await h.exited).toBe(1);
    expect(h.err).toContain('[demo] could not start next start: spawn EINVAL');
    expect(fs.existsSync(rootOf(h))).toBe(false);
  });

  it('ignores the server stopping twice', async () => {
    const h = harness();
    await start(h);
    h.server.emit('exit', 0, null);
    h.server.emit('exit', 0, null);
    expect(await h.exited).toBe(0);
  });
});

describe('defaults', () => {
  it('uses the real clock and timers when none are given', async () => {
    const h = harness();
    delete h.deps.now;
    delete h.deps.sleep;
    h.deps.serverStatus = jest
      .fn<DemoLauncherDeps['serverStatus']>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue({ status: 'ready', demo: true });
    await start(h);
    expect(h.out).toContain('[demo] ready: http://localhost:3151');
    h.server.emit('exit', 0, null);
    expect(await h.exited).toBe(0);
  });
});
