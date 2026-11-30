import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import path from 'node:path';
import { gitHead } from '../launcher/git-head.js';

/**
 * `npm run app` and an app that is already running (DECISIONS #140), in real processes.
 *
 * The command line comes from the root `package.json`, as npm runs it, with
 * `src/launcher/test-support/app-attach-fixture.ts` in place of `scripts/app.ts`: the launcher's
 * own first step (`attachToRunningApp`) on this real checkout (its git commit, its node_modules),
 * pointed at a port picked here, where a stand-in app answers `GET /api/credentials/status` as
 * this app does, with the build stamp each case sets. `scripts/app.ts` itself always probes 3141,
 * the owner's live app, so it is never run against a stand-in.
 *
 * Nothing here builds, starts `next`, opens a browser (the fixture prints `would open <url>`) or
 * calls `op`, and no port is 3141 or 3151.
 *
 * Repo root = `process.cwd()`.
 */

const ROOT = process.cwd();
const LAUNCHER = 'scripts/app.ts';
const FIXTURE = 'src/launcher/test-support/app-attach-fixture.ts';
const EXIT_MS = 20_000;
const TEST_TIMEOUT_MS = EXIT_MS + 5_000;
const BUILT_AT = '2026-11-28T08:30:00.000Z';
const OTHER_COMMIT = '0123456789abcdef0123456789abcdef01234567';

/** The `app` script, split into words, with the fixture in place of the launcher. */
function fixtureCommand(): string[] {
  const parsed = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  const words = (parsed.scripts?.app ?? '').trim().split(/\s+/);
  if (words.filter((word) => word === LAUNCHER).length !== 1) {
    throw new Error(`the app script does not name ${LAUNCHER} exactly once: ${words.join(' ')}`);
  }
  return words.map((word) => (word === LAUNCHER ? FIXTURE : word));
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

const groups: number[] = [];

afterEach(() => {
  for (const pid of groups.splice(0)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
});

function runFixture(port: number): Promise<Run> {
  const [command = '', ...args] = fixtureCommand();
  const child = spawn(command, [...args, String(port)], {
    cwd: ROOT,
    env: {
      // node_modules/.bin for tsx, Node's own directory, and git (in /usr/bin on macOS and Linux).
      PATH: [
        path.join(ROOT, 'node_modules', '.bin'),
        path.dirname(process.execPath),
        '/usr/bin',
        '/bin',
      ].join(path.delimiter),
      HOME: process.env.HOME ?? ROOT,
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (child.pid !== undefined) groups.push(child.pid);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the fixture did not exit')), EXIT_MS);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** What the stand-in app answers; set per test. */
let statusBody: unknown = { status: 'ready' };
let server: http.Server;
let port: number;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url !== '/api/credentials/status') {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(statusBody));
  });
  port = await new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** This checkout's commit: the cases below need a git checkout, as CI's is. */
function checkoutCommit(): string {
  const head = gitHead(ROOT);
  if (head === null) throw new Error('this test runs in a git checkout; git rev-parse failed');
  return head;
}

describe('npm run app, with this app already running on the port', () => {
  it(
    'built from another commit: prints the out-of-date notice and how to restart, then still opens the browser',
    async () => {
      statusBody = {
        status: 'ready',
        build: { kind: 'build', commit: OTHER_COMMIT, builtAt: BUILT_AT },
      };

      const run = await runFixture(port);

      expect(run.code).toBe(0);
      expect(run.stderr).toContain(
        `[app] the app already running at http://localhost:${port} is out of date: it was built from commit 0123456789ab, and this checkout is at ${checkoutCommit().slice(0, 12)}.`
      );
      expect(run.stderr).toContain(
        "[app] To run this checkout's code: stop that app (Ctrl-C in its terminal), then run:"
      );
      expect(run.stderr).toContain('npm run app -- --build');
      expect(run.stdout).toContain(`would open http://localhost:${port}`);
      expect(run.stdout).toContain('attached');
    },
    TEST_TIMEOUT_MS
  );

  it(
    'an older app that reports no build stamp: the same notice',
    async () => {
      statusBody = { status: 'ready' };

      const run = await runFixture(port);

      expect(run.code).toBe(0);
      expect(run.stderr).toContain(
        'is out of date: it is older than this checkout (it does not say which version it was built from).'
      );
      expect(run.stdout).toContain(`would open http://localhost:${port}`);
    },
    TEST_TIMEOUT_MS
  );

  it(
    "built from this checkout's commit: no notice, just the browser",
    async () => {
      statusBody = {
        status: 'ready',
        build: { kind: 'build', commit: checkoutCommit(), builtAt: BUILT_AT },
      };

      const run = await runFixture(port);

      expect(run.code).toBe(0);
      expect(run.stderr).not.toContain('out of date');
      expect(run.stdout).toContain(
        `[app] already running at http://localhost:${port} (status: ready) — opening the browser.`
      );
      expect(run.stdout).toContain(`would open http://localhost:${port}`);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'a dev server: no notice',
    async () => {
      statusBody = { status: 'ready', build: { kind: 'dev' } };

      const run = await runFixture(port);

      expect(run.code).toBe(0);
      expect(run.stderr).not.toContain('out of date');
    },
    TEST_TIMEOUT_MS
  );

  it(
    'a listener that is not this app is left to the launcher (not attached, nothing opened)',
    async () => {
      statusBody = '<html>';

      const run = await runFixture(port);

      expect(run.code).toBe(3);
      expect(run.stdout).toContain('not attached: foreign');
      expect(run.stdout).not.toContain('would open');
    },
    TEST_TIMEOUT_MS
  );
});
