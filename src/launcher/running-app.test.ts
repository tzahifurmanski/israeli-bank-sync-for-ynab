import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { InstallState } from './install-state.js';
import type { ProbeOutcome } from './probe.js';
import {
  ALREADY_RUNNING_PROBE_MS,
  attachToRunningApp,
  probeStatus,
  readRunningBuild,
  type AttachDeps,
} from './running-app.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const BUILT_AT = '2026-11-28T08:30:00.000Z';
const CLEAN: InstallState = { lockfile: { kind: 'match' }, unpatched: [] };

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
});

/** A loopback server on a free port; never 3141 or 3151. */
function listen(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });
}

function closedPort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

describe('probeStatus, on real sockets', () => {
  it('a server that answers is reachable, with its JSON body', async () => {
    let path = '';
    const port = await listen((req, res) => {
      path = req.url ?? '';
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ status: 'ready' }));
    });

    expect(await probeStatus(port, 2000)).toEqual({ reachable: true, body: { status: 'ready' } });
    expect(path).toBe('/api/credentials/status');
  });

  it('a body that is not JSON is reachable with no body (a foreign listener)', async () => {
    const port = await listen((_req, res) => res.end('<html>'));

    expect(await probeStatus(port, 2000)).toEqual({ reachable: true, body: undefined });
  });

  it('nothing listening is refused', async () => {
    expect(await probeStatus(await closedPort(), 2000)).toMatchObject({
      reachable: false,
      failure: 'refused',
    });
  });

  it('a listener that never answers is a timeout, not a free port', async () => {
    const port = await listen(() => undefined);

    expect(await probeStatus(port, 200)).toMatchObject({ reachable: false, failure: 'timeout' });
  });
});

describe('readRunningBuild', () => {
  it('reads the stamp from the status body', () => {
    expect(
      readRunningBuild({ status: 'ready', build: { kind: 'build', commit: A, builtAt: BUILT_AT } })
    ).toEqual({ kind: 'build', commit: A, builtAt: BUILT_AT });
  });

  it.each([[{ status: 'ready' }], [{ status: 'ready', build: 'x' }], [null], ['text']])(
    'no readable stamp in %p is null',
    (body) => {
      expect(readRunningBuild(body)).toBeNull();
    }
  );
});

interface Recorded {
  out: string[];
  warn: string[];
  opened: string[];
}

function deps(
  outcome: ProbeOutcome,
  overrides: Partial<AttachDeps> = {}
): { deps: AttachDeps; seen: Recorded; probed: number[] } {
  const seen: Recorded = { out: [], warn: [], opened: [] };
  const probed: number[] = [];
  return {
    seen,
    probed,
    deps: {
      port: 4567,
      rootDir: '/checkout',
      forceBuild: false,
      out: (line) => seen.out.push(line),
      warn: (line) => seen.warn.push(line),
      openBrowser: (url) => seen.opened.push(url),
      probe: async (_port, timeoutMs) => {
        probed.push(timeoutMs);
        return outcome;
      },
      checkout: () => ({ commit: A, newestSourceMtimeMs: 0 }),
      install: () => CLEAN,
      ...overrides,
    },
  };
}

const app = (build?: unknown): ProbeOutcome => ({
  reachable: true,
  body: build === undefined ? { status: 'ready' } : { status: 'ready', build },
});

describe('attachToRunningApp', () => {
  it.each([
    ['nothing listening', { reachable: false, failure: 'refused', detail: 'ECONNREFUSED' }, 'free'],
    ['a foreign listener', { reachable: true, body: '<html>' }, 'foreign'],
    ['a slow listener', { reachable: false, failure: 'timeout', detail: 'TimeoutError' }, 'slow'],
  ] as const)('%s: not attached, the port state handed back', async (_name, outcome, kind) => {
    const { deps: d, seen } = deps(outcome);

    expect(await attachToRunningApp(d)).toEqual({ attached: false, state: { kind } });
    expect(seen).toEqual({ out: [], warn: [], opened: [] });
  });

  it('probes with the already-running timeout (3 s): a slow port is taken, never free', async () => {
    const { deps: d, probed } = deps(app({ kind: 'build', commit: A, builtAt: BUILT_AT }));

    await attachToRunningApp(d);

    expect(probed).toEqual([ALREADY_RUNNING_PROBE_MS]);
    expect(ALREADY_RUNNING_PROBE_MS).toBe(3000);
  });

  it('this app, from this commit: opens the browser and says nothing more', async () => {
    const { deps: d, seen } = deps(app({ kind: 'build', commit: A, builtAt: BUILT_AT }));

    expect(await attachToRunningApp(d)).toEqual({ attached: true });
    expect(seen.warn).toEqual([]);
    expect(seen.out).toEqual([
      '[app] already running at http://localhost:4567 (status: ready) — opening the browser.',
    ]);
    expect(seen.opened).toEqual(['http://localhost:4567']);
  });

  it('this app, from another commit: the notice and the restart line, then the browser anyway', async () => {
    const { deps: d, seen } = deps(app({ kind: 'build', commit: B, builtAt: BUILT_AT }));

    expect(await attachToRunningApp(d)).toEqual({ attached: true });
    expect(seen.warn).toEqual([
      '[app] the app already running at http://localhost:4567 is out of date: it was built from commit bbbbbbbbbbbb, and this checkout is at aaaaaaaaaaaa.',
      "[app] To run this checkout's code: stop that app (Ctrl-C in its terminal), then run: npm run app -- --build",
    ]);
    expect(seen.opened).toEqual(['http://localhost:4567']);
  });

  it('an older app with no stamp gets the notice too', async () => {
    const { deps: d, seen } = deps(app());

    await attachToRunningApp(d);

    expect(seen.warn[0]).toContain('is out of date: it is older than this checkout');
  });

  it('a dev server gets no notice', async () => {
    const { deps: d, seen } = deps(app({ kind: 'dev' }));

    await attachToRunningApp(d);

    expect(seen.warn).toEqual([]);
  });

  it('node_modules behind: its line, and the install step in the restart line', async () => {
    const { deps: d, seen } = deps(app({ kind: 'build', commit: B, builtAt: BUILT_AT }), {
      install: () => ({
        lockfile: { kind: 'mismatch', count: 2, first: 'node_modules/next' },
        unpatched: [],
      }),
    });

    await attachToRunningApp(d);

    expect(seen.warn[0]).toContain('node_modules does not match package-lock.json');
    expect(seen.warn.at(-1)).toContain('then run: npm install && npm run app -- --build');
  });

  it('--build is ignored while the app runs, and says so', async () => {
    const { deps: d, seen } = deps(app({ kind: 'build', commit: A, builtAt: BUILT_AT }), {
      forceBuild: true,
    });

    await attachToRunningApp(d);

    expect(seen.warn).toEqual([
      '[app] --build was ignored — the app is already running. Stop the running server (Ctrl-C in its terminal) and re-run to force a rebuild.',
    ]);
  });

  it('reads the checkout only when the app is there (a free port costs no git call)', async () => {
    let reads = 0;
    const { deps: d } = deps(
      { reachable: false, failure: 'refused', detail: 'ECONNREFUSED' },
      {
        checkout: () => {
          reads += 1;
          return { commit: A, newestSourceMtimeMs: 0 };
        },
      }
    );

    await attachToRunningApp(d);

    expect(reads).toBe(0);
  });

  it('by default reads the real checkout and probes the real port', async () => {
    const port = await listen((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ status: 'ready' }));
    });
    const seen: Recorded = { out: [], warn: [], opened: [] };

    const result = await attachToRunningApp({
      port,
      rootDir: process.cwd(),
      forceBuild: false,
      out: (line) => seen.out.push(line),
      warn: (line) => seen.warn.push(line),
      openBrowser: (url) => seen.opened.push(url),
    });

    expect(result).toEqual({ attached: true });
    expect(seen.warn[0]).toContain('is out of date: it is older than this checkout');
    expect(seen.opened).toEqual([`http://localhost:${port}`]);
  });
});

describe('another commit, judged by real git on a checkout in miniature (DECISIONS #140)', () => {
  const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (args: string[]): string =>
    execFileSync('git', args, { cwd: checkout, encoding: 'utf8', env: GIT_ENV }).trim();
  const commitAll = (message: string): string => {
    git(['add', '-A']);
    git([
      '-c',
      'user.name=Alex',
      '-c',
      'user.email=alex@example.invalid',
      'commit',
      '-q',
      '-m',
      message,
    ]);
    return git(['rev-parse', 'HEAD']);
  };
  const write = (relative: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(checkout, relative)), { recursive: true });
    fs.writeFileSync(path.join(checkout, relative), text);
  };

  let checkout: string;
  let built: string;

  beforeAll(() => {
    checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'running-app-git-'));
    git(['init', '-q']);
    write('src/sync/app.ts', 'export const a = 1;\n');
    write('README.md', 'one\n');
    built = commitAll('the commit the running app was built from');
  });

  afterAll(() => {
    fs.rmSync(checkout, { recursive: true, force: true });
  });

  async function attachTo(commit: string): Promise<string[]> {
    const seen: string[] = [];
    await attachToRunningApp({
      port: 4567,
      rootDir: checkout,
      forceBuild: false,
      out: () => undefined,
      warn: (line) => seen.push(line),
      openBrowser: () => undefined,
      probe: async () => app({ kind: 'build', commit, builtAt: BUILT_AT }),
    });
    return seen;
  }

  it('a pull that changes no watched file (documentation): no notice, nothing to restart', async () => {
    write('README.md', 'two\n');
    commitAll('documentation only');

    expect(await attachTo(built)).toEqual([]);
  });

  it('a pull that changes a watched file: the notice', async () => {
    write('src/sync/app.ts', 'export const a = 2;\n');
    const head = commitAll('a source change');

    expect((await attachTo(built))[0]).toContain(
      `it was built from commit ${built.slice(0, 12)}, and this checkout is at ${head.slice(0, 12)}.`
    );
  });

  it('a checkout without git (a tarball): the file times decide, not a commit', async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'running-app-plain-'));
    const seen: string[] = [];
    try {
      fs.mkdirSync(path.join(plain, 'src'));
      fs.writeFileSync(path.join(plain, 'src', 'a.ts'), 'export {};\n');
      await attachToRunningApp({
        port: 4567,
        rootDir: plain,
        forceBuild: false,
        out: () => undefined,
        warn: (line) => seen.push(line),
        openBrowser: () => undefined,
        probe: async () => app({ kind: 'build', commit: built, builtAt: BUILT_AT }),
      });
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }

    // Written today, after a build stamped 2026-11-28.
    expect(seen[0]).toContain('is out of date: files in this checkout changed after it was built');
  });

  it('a build commit this clone does not have: the notice (it cannot tell)', async () => {
    const lines = await attachTo('0123456789abcdef0123456789abcdef01234567');

    expect(lines[0]).toContain('is out of date: it was built from commit 0123456789ab');
  });
});
