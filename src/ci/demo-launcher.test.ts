import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DEMO_ROOT_MARKER, DEMO_YNAB_TOKEN } from '../sync/demo-mode.js';

/**
 * `npm run demo`'s lifecycle in real processes, on real timers (DECISIONS #129, #83).
 *
 * The command line comes from the root `package.json`, as npm runs it, with
 * `src/launcher/test-support/demo-fixture.ts` in place of `scripts/demo.ts`: the real
 * `runDemoLauncher`, a real stand-in YNAB, a real temporary root, real signals, and a stand-in
 * for `next start` that starts a stand-in sync worker which writes into the root as it stops.
 * One run: start, serve a request from the server and from the stand-in YNAB, stay up (an
 * `unref`'d timer that was the only pending work would have let it exit 0 here), SIGINT to the
 * launcher ALONE (not its group), then: exit 0, the server and the worker gone, both ports
 * closed, and the root removed only after the worker's last write, so it stays gone.
 *
 * The real `scripts/demo.ts` is run too, with `--help` and a bad flag. Nothing here builds,
 * opens a browser, or touches port 3141 (the ports are free ones picked here).
 *
 * Repo root = `process.cwd()`.
 */

const ROOT = process.cwd();
const SCRIPT = 'scripts/demo.ts';
const FIXTURE = 'src/launcher/test-support/demo-fixture.ts';
const READY_MS = 20_000;
const EXIT_MS = 20_000;
const TEST_TIMEOUT_MS = READY_MS + EXIT_MS + 10_000;

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function demoCommand(): string[] {
  const parsed = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  const script = parsed.scripts?.demo ?? '';
  if (!/^[\w ./=@-]+$/.test(script)) throw new Error(`not a plain command: ${script}`);
  return script.trim().split(/\s+/);
}

interface Launched {
  pid: number;
  output(): string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

const groups: number[] = [];
let parent: string;

beforeAll(() => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-launcher-ci-'));
});

afterEach(() => {
  for (const pid of groups.splice(0)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
});

afterAll(() => {
  fs.rmSync(parent, { recursive: true, force: true });
});

function launch(script: string, args: string[]): Launched {
  const words = demoCommand();
  const [command = '', ...rest] = words.map((word) => (word === SCRIPT ? script : word));
  const child = spawn(command, [...rest, ...args], {
    cwd: ROOT,
    env: {
      // `ps` (the launcher lists the server's workers with it) lives in /bin or /usr/bin.
      PATH: [
        path.join(ROOT, 'node_modules', '.bin'),
        path.dirname(process.execPath),
        '/bin',
        '/usr/bin',
      ].join(path.delimiter),
      HOME: process.env.HOME ?? os.tmpdir(),
      TMPDIR: os.tmpdir(),
      // Every module transformed afresh, as on a first run on a clean machine (tsx's on-disk cache
      // once hid a transform the guard refused, DECISIONS #129).
      TSX_DISABLE_CACHE: '1',
      // Must never reach the demo server (`demoServerEnv` is an allow-list).
      YNAB_TOKEN_REF: 'op://Vault/Item/field',
      YNAB_SYNC_TEST_YNAB_BASE_URL: 'http://127.0.0.1:9',
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (child.pid === undefined) throw new Error('could not start the launcher');
  groups.push(child.pid);
  let text = '';
  child.stdout.on('data', (c: Buffer) => (text += c.toString()));
  child.stderr.on('data', (c: Buffer) => (text += c.toString()));
  return {
    pid: child.pid,
    output: () => text,
    exited: new Promise((resolve) =>
      child.once('close', (code, signal) => resolve({ code, signal }))
    ),
  };
}

async function waitFor(what: string, done: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleepMs(25);
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function refused(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(true));
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('the npm run demo command line', () => {
  it('runs the launcher as node with the tsx loader, never under the tsx CLI', () => {
    const [command, ...args] = demoCommand();
    expect(command).toBe('node');
    expect(args).toEqual(['--import', 'tsx', SCRIPT]);
  });

  it(
    'loads the real launcher: --help exits 0 with the usage, a bad flag exits 2',
    async () => {
      const help = launch(SCRIPT, ['--help']);
      expect(await help.exited).toEqual({ code: 0, signal: null });
      expect(help.output()).toContain('Usage: npm run demo');

      const bad = launch(SCRIPT, ['--port', '3141']);
      expect(await bad.exited).toEqual({ code: 2, signal: null });
      expect(bad.output()).toContain("the app's own port");
    },
    TEST_TIMEOUT_MS
  );
});

describe('a demo run, start to Ctrl-C', () => {
  it(
    'serves, stays up, and on SIGINT stops the server and its worker, closes both ports and removes its root',
    async () => {
      const port = await freePort();
      const launched = launch(FIXTURE, [
        '--no-open',
        '--port',
        String(port),
        '--root-parent',
        parent,
      ]);

      await waitFor(
        'the demo to be ready',
        () => launched.output().includes('[demo] ready'),
        READY_MS
      );
      const out = launched.output();
      const root = /\[demo\] temporary project root: (.+)/.exec(out)?.[1]?.trim() ?? '';
      const standInUrl = /\[demo\] stand-in YNAB on (\S+)/.exec(out)?.[1] ?? '';
      const [, serverPid, workerPid] = /server ready (\d+) (\d+)/.exec(out) ?? [];
      expect(out).toContain(`[demo] ready: http://localhost:${port}`);
      expect(out).not.toContain('would open');
      expect(fs.existsSync(path.join(root, DEMO_ROOT_MARKER))).toBe(true);
      expect(path.dirname(root)).toBe(fs.realpathSync(parent));

      // One request to each: the server answers as a demo server, with nothing leaked to it.
      const status = (await (
        await fetch(`http://127.0.0.1:${port}/api/credentials/status`)
      ).json()) as { demo?: boolean; leaked?: string[] };
      expect(status).toEqual({ status: 'ready', demo: true, leaked: [] });
      const accounts = await fetch(`${standInUrl}/v1/budgets/last-used/accounts`, {
        headers: { authorization: `Bearer ${DEMO_YNAB_TOKEN}` },
      });
      expect(accounts.status).toBe(200);

      // Nothing but its children keeps it alive, and it is still here.
      await sleepMs(300);
      expect(isAlive(launched.pid)).toBe(true);

      process.kill(launched.pid, 'SIGINT'); // the launcher alone, as `kill <pid>` does
      const exit = await Promise.race([
        launched.exited,
        sleepMs(EXIT_MS).then(() => ({ code: -1, signal: null })),
      ]);

      // The server's code (130), with no "port in use" explanation of it.
      expect(exit).toEqual({ code: 130, signal: null });
      expect(launched.output()).not.toContain('exited with code');
      expect(launched.output()).toContain('server got SIGINT');
      expect(launched.output()).toContain('[demo] removed the temporary project root.');
      expect(launched.output()).toMatch(
        /\[demo-net-guard\] launcher: \d+ loopback connection\(s\).*0 refused/
      );
      expect(isAlive(Number(serverPid))).toBe(false);
      expect(isAlive(Number(workerPid))).toBe(false);
      expect(await refused(port)).toBe(true);
      expect(await refused(Number(new URL(standInUrl).port))).toBe(true);
      // The worker's last write landed before the removal, so nothing comes back.
      expect(fs.existsSync(root)).toBe(false);
      await sleepMs(800);
      expect(fs.existsSync(root)).toBe(false);
    },
    TEST_TIMEOUT_MS
  );

  it(
    '--keep leaves the root and says where',
    async () => {
      const port = await freePort();
      const launched = launch(FIXTURE, [
        '--no-open',
        '--keep',
        '--port',
        String(port),
        '--root-parent',
        parent,
      ]);
      await waitFor(
        'the demo to be ready',
        () => launched.output().includes('[demo] ready'),
        READY_MS
      );
      process.kill(launched.pid, 'SIGTERM');
      expect(await launched.exited).toEqual({ code: 143, signal: null });
      const kept = /\[demo\] kept the temporary project root: (.+)/.exec(launched.output())?.[1];
      expect(kept && fs.existsSync(path.join(kept.trim(), DEMO_ROOT_MARKER))).toBe(true);
    },
    TEST_TIMEOUT_MS
  );
});
