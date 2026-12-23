import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { applyEvent, initJobState } from '../sync/job-state.js';
import { addDaysYmd, israelYmd } from '../sync/calendar.js';
import {
  DEMO_ENV,
  DEMO_YNAB_TOKEN,
  DEMO_YNAB_URL_ENV,
  demoCredentialBundle,
} from '../sync/demo-mode.js';
import { isWorkerChildReport, type JobSpec, type SyncEvent } from '../sync/sync-events.js';
import { workerCommand } from '../sync/worker-command.js';
import { YNAB_BASE_URL_ENV } from '../sync/ynab-base-url.js';
import { createDemoRoot, demoAccountsConfig } from '../demo/demo-root.js';
import { createDemoYnabModel } from '../demo/demo-ynab.js';
import { startYnabStandIn, type YnabStandIn } from '../demo/ynab-stand-in.js';

/**
 * Demo mode never leaves this machine, and never loads the bank scrapers (DECISIONS #129).
 *
 * These run the REAL sync worker (`scripts/sync-cli.ts`, spawned with the server's own
 * `workerCommand`) in demo mode over all eight demo accounts, against the real stand-in YNAB, in a
 * real demo root, and read the evidence each process leaves:
 *   - the network guard's exit report on the worker's stderr: every connection was to the
 *     stand-in on 127.0.0.1, and none was refused;
 *   - every module the worker loaded (a preload records `require.cache` at exit): no
 *     `israeli-bank-scrapers`, no Puppeteer. A positive control, the same worker with demo mode
 *     off, shows the recorder does see them when they load.
 * And a probe process installs the real guard over stand-in connect and lookup functions, so a
 * broken guard is recorded as a leak instead of reaching the network, and tries every way out.
 *
 * Repo root = `process.cwd()` (as in the other `src/ci` tests).
 */

const ROOT = process.cwd();
const WORKER = workerCommand(ROOT);
const TSX_LOADER = WORKER.args[1] ?? '';
const TIMEOUT_MS = 60_000;

let tmp: string;
let recorder: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-network-'));
  recorder = path.join(tmp, 'record-modules.mjs');
  fs.writeFileSync(
    recorder,
    [
      "import { createRequire } from 'node:module';",
      "import { writeFileSync } from 'node:fs';",
      'const require = createRequire(import.meta.url);',
      "process.on('exit', () => writeFileSync(process.env.MODULE_LOG, JSON.stringify(Object.keys(require.cache))));",
      '',
    ].join('\n')
  );
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  modules: string[];
}

function run(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  stdin: string
): Promise<Run> {
  const moduleLog = path.join(tmp, `modules-${Date.now()}-${Math.random()}.json`);
  const child = spawn(command, args, {
    cwd,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? os.tmpdir(),
      // The server hands the worker its TMPDIR; the demo root check compares against it.
      TMPDIR: os.tmpdir(),
      TZ: 'Asia/Jerusalem',
      MODULE_LOG: moduleLog,
      // Every module transformed afresh, as on a first run on a clean machine: tsx's on-disk
      // cache once hid that esbuild starts a worker thread for a transform after the guard is in.
      TSX_DISABLE_CACHE: '1',
      ...env,
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
  child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
  child.stdin.on('error', () => undefined);
  child.stdin.end(stdin);
  const killer = setTimeout(() => {
    try {
      process.kill(-(child.pid ?? 0), 'SIGKILL');
    } catch {
      // gone
    }
  }, TIMEOUT_MS - 5_000);
  return new Promise((resolve) => {
    child.on('close', (code) => {
      clearTimeout(killer);
      const modules = fs.existsSync(moduleLog)
        ? (JSON.parse(fs.readFileSync(moduleLog, 'utf8')) as string[])
        : [];
      resolve({ code, stdout, stderr, modules });
    });
  });
}

/** The worker, with the module recorder preloaded before tsx's loader and the script. */
const runWorker = (cwd: string, env: Record<string, string>, spec: JobSpec): Promise<Run> =>
  run(
    WORKER.command,
    ['--import', pathToFileURL(recorder).href, ...WORKER.args],
    cwd,
    env,
    JSON.stringify(spec)
  );

const scraperModules = (modules: string[]): string[] =>
  modules.filter((m) => /[\\/]node_modules[\\/](israeli-bank-scrapers|puppeteer)/.test(m));

describe('a demo sync, start to finish, as a real worker process', () => {
  let standIn: YnabStandIn;
  let root: string;
  let spec: JobSpec;

  beforeAll(async () => {
    const today = israelYmd(Date.now());
    standIn = await startYnabStandIn({
      model: createDemoYnabModel(today),
      token: DEMO_YNAB_TOKEN,
    });
    root = await createDemoRoot({
      checkoutRoot: process.cwd(),
      ynabBaseUrl: standIn.baseUrl,
      parent: tmp,
    });
    const bundle = demoCredentialBundle();
    spec = {
      budgetId: 'last-used',
      sessionsDir: path.join(root, 'data', 'sessions'),
      historySinceDate: addDaysYmd(today, -540),
      staggerMs: 300,
      showBrowser: false,
      accounts: demoAccountsConfig().mappings.map((m) => ({
        ynabAccountId: m.ynabAccountId ?? '',
        ynabAccountName: m.ynabAccountName ?? '',
        provider: m.provider ?? '',
        ...(m.itemName !== undefined ? { itemName: m.itemName } : {}),
        ...(m.providerAccountNumber !== undefined
          ? { providerAccountNumber: m.providerAccountNumber }
          : {}),
        startDate: addDaysYmd(today, -30),
      })),
      credentials: {
        ynabAccessToken: DEMO_YNAB_TOKEN,
        banks: Object.fromEntries(
          Object.entries(bundle.banks).map(([item, entry]) => [item, entry.fields])
        ),
      },
    };
  });

  afterAll(async () => {
    await standIn.close();
  });

  afterEach(() => {
    standIn.requests.length = 0;
  });

  const demoEnv = (): Record<string, string> => ({
    [DEMO_ENV]: '1',
    [DEMO_YNAB_URL_ENV]: standIn.baseUrl,
  });

  it.each([
    ['in a worker thread (the default)', {}],
    ['in a child process (ESBUILD_WORKER_THREADS=0)', { ESBUILD_WORKER_THREADS: '0' }],
  ] as const)(
    'syncs to the end on a transform cache that holds only what a run outside demo mode loaded, esbuild transforming %s',
    async (_how, esbuildEnv) => {
      // CI's state, and a machine that ran `npm run app` before `npm run demo`: tsx has the
      // worker's static imports cached, so its first transform (and esbuild's first worker
      // thread) comes AFTER the guard, for a module only the demo path imports.
      const parent = fs.mkdtempSync(path.join(tmp, 'warm-cache-'));
      const warmRoot = await createDemoRoot({
        checkoutRoot: process.cwd(),
        ynabBaseUrl: standIn.baseUrl,
        parent,
      });
      const ownCache = { TMPDIR: parent, TSX_DISABLE_CACHE: '', ...esbuildEnv }; // a cache of its own
      const warm = await runWorker(parent, ownCache, { not: 'a job' } as unknown as JobSpec);
      expect(warm.code).not.toBe(0); // it refused the spec, after loading its static imports
      expect(fs.readdirSync(parent).some((n) => n.startsWith('tsx-'))).toBe(true);

      const result = await runWorker(
        warmRoot,
        { ...demoEnv(), ...ownCache },
        {
          ...spec,
          sessionsDir: path.join(warmRoot, 'data', 'sessions'),
        }
      );
      expect({
        code: result.code,
        stderr: result.code === 0 ? '' : result.stderr.slice(-3000),
      }).toEqual({ code: 0, stderr: '' });
      expect(result.stderr).toMatch(/\[demo-net-guard\] worker: .*0 refused/);
    },
    TIMEOUT_MS
  );

  it(
    'syncs every demo account, connecting only to the stand-in on 127.0.0.1, never loading the scrapers',
    async () => {
      const result = await runWorker(root, demoEnv(), spec);

      // A failed run shows why: the worker's own last words (invented data only).
      expect({
        code: result.code,
        stderr: result.code === 0 ? '' : result.stderr.slice(-3000),
      }).toEqual({
        code: 0,
        stderr: '',
      });
      let state = initJobState(
        'demo',
        spec.accounts.map((a) => ({
          accountId: a.ynabAccountId,
          name: a.ynabAccountName,
          provider: a.provider,
        }))
      );
      for (const line of result.stdout.split('\n').filter((l) => l.trim() !== '')) {
        const parsed: unknown = JSON.parse(line);
        if (isWorkerChildReport(parsed)) continue;
        state = applyEvent(state, parsed as SyncEvent);
      }
      expect(state.status).toBe('done');
      expect(state.accounts.map((a) => a.phase)).toEqual(Array(8).fill('done'));
      expect(fs.readdirSync(path.join(root, 'data', 'sessions'))).toHaveLength(8);

      // The guard's own report: every connection to the stand-in, none refused.
      const report =
        /\[demo-net-guard\] worker: (\d+) loopback connection\(s\) \(([^)]*)\), (\d+) refused/.exec(
          result.stderr
        );
      expect(report).not.toBeNull();
      expect(Number(report?.[1])).toBeGreaterThan(0);
      expect(report?.[2]).toBe(`127.0.0.1:${standIn.port}`);
      expect(report?.[3]).toBe('0');
      expect(standIn.requests.every((r) => r.authorized)).toBe(true);
      expect(standIn.requests.length).toBe(Number(report?.[1]));

      // No scraper library, no Puppeteer, and no browser (no child-spawned report).
      expect(result.modules.length).toBeGreaterThan(0);
      expect(scraperModules(result.modules)).toEqual([]);
      expect(result.stdout).not.toContain('child-spawned');
      expect(result.stdout + result.stderr).not.toContain(DEMO_YNAB_TOKEN);
    },
    TIMEOUT_MS
  );

  it(
    'positive control: with demo mode off the same recorder sees the scraper library load',
    async () => {
      const result = await runWorker(
        tmp,
        { [YNAB_BASE_URL_ENV]: standIn.baseUrl },
        { ...spec, accounts: [] }
      );

      expect(result.code).toBe(0);
      expect(scraperModules(result.modules).length).toBeGreaterThan(0);
      // And the demo stand-in address is never read when the switch is off.
      expect(result.stderr).not.toContain('demo-net-guard');
    },
    TIMEOUT_MS
  );

  it(
    'refuses a demo run outside a launcher-made root, before any request',
    async () => {
      const notARoot = fs.mkdtempSync(path.join(tmp, 'not-a-root-'));
      const result = await runWorker(notARoot, demoEnv(), spec);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain('demo mode: the project root has no demo marker');
      expect(result.stdout).toBe('');
      expect(standIn.requests).toEqual([]);
    },
    TIMEOUT_MS
  );

  it(
    'refuses to send any token but the demo one to the stand-in',
    async () => {
      const result = await runWorker(root, demoEnv(), {
        ...spec,
        credentials: { ...spec.credentials, ynabAccessToken: 'real-looking-token-zq7Kp3Xv' },
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain('refusing any other token');
      expect(result.stdout + result.stderr).not.toContain('real-looking-token-zq7Kp3Xv');
      expect(standIn.requests).toEqual([]);
    },
    TIMEOUT_MS
  );

  it(
    'ignores the demo stand-in address while the switch is off',
    async () => {
      const result = await runWorker(
        tmp,
        { [DEMO_YNAB_URL_ENV]: standIn.baseUrl, [YNAB_BASE_URL_ENV]: 'http://127.0.0.1:9' },
        { ...spec, accounts: [] }
      );

      // It went to the test override (nothing listens on :9), never to the stand-in.
      expect(standIn.requests).toEqual([]);
      expect(result.stderr).not.toContain('demo-net-guard');
    },
    TIMEOUT_MS
  );
});

describe('the guard installed in a real process', () => {
  /**
   * Runs under tsx: replaces `net.Socket.prototype.connect` and `dns.lookup` with stand-ins that
   * record any off-machine attempt as a LEAK (and never connect), then installs the real guard
   * over them and tries every way out. Loopback is let through to the real connect.
   */
  const PROBE = `
import net from 'node:net';
import dns from 'node:dns';
import dgram from 'node:dgram';
import http from 'node:http';
import { installDemoNetGuardInProcess } from ${JSON.stringify(
    pathToFileURL(path.join(ROOT, 'src', 'sync', 'demo-net-guard.ts')).href
  )};
const leaks = [];
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = (o && typeof o === 'object' ? o.host : args[1]) ?? 'localhost';
  if (host !== '127.0.0.1' && host !== 'localhost') { leaks.push('connect ' + host); throw new Error('stubbed'); }
  return realConnect.apply(this, args);
};
const realLookup = dns.lookup;
dns.lookup = function (host, ...rest) {
  if (host === '127.0.0.1' || host === 'localhost') return realLookup.call(this, host, ...rest);
  leaks.push('lookup ' + host);
  rest.at(-1)?.(new Error('stubbed'));
};
dgram.Socket.prototype.send = function () { leaks.push('send'); };
const guard = await installDemoNetGuardInProcess('probe');
const refused = [];
const attempt = async (name, fn) => { try { await fn(); } catch (e) { refused.push(name + ': ' + (e.cause?.name ?? e.name)); } };
await attempt('fetch https', () => fetch('https://api.ynab.com/v1/budgets'));
await attempt('fetch ip', () => fetch('http://192.0.2.1/'));
await attempt('net.connect', () => net.connect({ host: 'example.com', port: 80 }));
await attempt('dns.lookup', () => new Promise((ok, no) => dns.lookup('example.com', (e) => (e ? no(e) : ok()))));
await attempt('dns.promises.lookup', () => dns.promises.lookup('example.com'));
await attempt('dns.resolve4', () => dns.promises.resolve4('example.com'));
await attempt('udp', () => dgram.createSocket('udp4').send('x', 53, '192.0.2.1'));
const server = http.createServer((q, r) => r.end('local ok')).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const local = await (await fetch('http://127.0.0.1:' + server.address().port + '/')).text();
server.close();
console.log(JSON.stringify({ leaks, refused, local, report: guard.report() }));
process.exit(0);
`;

  /**
   * The four ways round a guard that judged the host NAME (an independent review): a caller's own
   * `lookup` that answers a non-loopback address for `localhost`, a `dns.Resolver` (callback and
   * promise), `dns.lookupService`, and a worker thread (a fresh, unpatched `net`). The stand-ins
   * below are installed first and record any attempt that gets past the guard as a LEAK without
   * sending anything: a broken guard shows up here, never on the network.
   */
  const BYPASS_PROBE = `
import net from 'node:net';
import dns from 'node:dns';
import { Worker } from 'node:worker_threads';
import { demoThreadPreload, installDemoNetGuardInProcess } from ${JSON.stringify(
    pathToFileURL(path.join(ROOT, 'src', 'sync', 'demo-net-guard.ts')).href
  )};
const leaks = [];
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (o && typeof o === 'object' && typeof o.lookup === 'function') {
    const inner = o.lookup;
    o.lookup = (host, opts, cb) => inner(host, opts, (err, address, family) => {
      const list = Array.isArray(address) ? address.map((a) => a.address) : [address];
      if (!err && list.some((a) => !String(a).startsWith('127.'))) {
        leaks.push('connect to ' + list.join(','));
        return cb(new Error('stubbed'));
      }
      cb(err, address, family);
    });
  }
  return realConnect.apply(this, args);
};
for (const proto of [dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  proto.resolve4 = function (host) { leaks.push('resolver ' + host); throw new Error('stubbed'); };
}
dns.lookupService = function (address) { leaks.push('lookupService ' + address); throw new Error('stubbed'); };
dns.promises.lookupService = function (address) { leaks.push('lookupService ' + address); throw new Error('stubbed'); };
await installDemoNetGuardInProcess('probe', { threadPreload: demoThreadPreload(${JSON.stringify(ROOT)}) });
const refused = [];
const attempt = async (name, fn) => { try { await fn(); refused.push(name + ': not refused'); } catch (e) { refused.push(name + ': ' + (e.cause?.name ?? e.name)); } };
await attempt('own lookup', () => new Promise((ok, no) => {
  const socket = net.connect({ host: 'localhost', port: 9, lookup: (h, o, cb) => (o && o.all ? cb(null, [{ address: '192.0.2.1', family: 4 }]) : cb(null, '192.0.2.1', 4)) });
  socket.once('connect', () => { socket.destroy(); ok(); });
  socket.once('error', no);
}));
await attempt('Resolver', () => new dns.Resolver().resolve4('example.com', () => {}));
await attempt('promises.Resolver', () => new dns.promises.Resolver().resolve4('example.com'));
await attempt('lookupService', () => dns.lookupService('192.0.2.1', 80, () => {}));
await attempt('promises.lookupService', () => dns.promises.lookupService('192.0.2.1', 80));
await attempt('eval worker thread', () => { const w = new Worker('process.exit(0)', { eval: true }); leaks.push('eval worker started'); return w.terminate(); });
// A thread from a file starts with the guard in it: its own connect to a name off this machine is
// refused before its lookup. The lookup it hands in records a leak and fails, so even a thread
// without the guard sends nothing.
const thread = await new Promise((done) => {
  const w = new Worker(new URL(process.argv[2])); // the thread file, a file URL
  w.once('message', (m) => { done(m); void w.terminate(); });
  w.once('error', (e) => done({ error: e.message }));
});
console.log(JSON.stringify({ leaks, refused, thread }));
process.exit(0);
`;

  /** The thread the probe starts from a file: what its own connect off this machine met. */
  const THREAD_PROBE = `
import net from 'node:net';
import { parentPort } from 'node:worker_threads';
const leaks = [];
let outcome;
try {
  const socket = net.connect({
    host: 'api.ynab.com',
    port: 443,
    lookup: (host, o, cb) => { leaks.push('thread lookup ' + host); cb(new Error('stubbed')); },
  });
  socket.once('error', () => undefined);
  outcome = 'not refused';
} catch (e) {
  outcome = e.cause?.name ?? e.name;
}
parentPort.postMessage({ outcome, leaks });
`;

  it(
    'refuses a caller’s own lookup that answers off this machine, a Resolver, lookupService and an eval thread, and guards a file thread from its first line',
    async () => {
      const probe = path.join(tmp, 'bypass-probe.mjs');
      fs.writeFileSync(probe, BYPASS_PROBE);
      const threadFile = path.join(tmp, 'thread-probe.mjs');
      fs.writeFileSync(threadFile, THREAD_PROBE);
      const result = await run(
        process.execPath,
        ['--import', TSX_LOADER, probe, pathToFileURL(threadFile).href],
        tmp,
        {},
        ''
      );

      expect({ code: result.code, stderr: result.code === 0 ? '' : result.stderr }).toEqual({
        code: 0,
        stderr: '',
      });
      const out = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}') as {
        leaks: string[];
        refused: string[];
        thread: unknown;
      };
      expect(out.leaks).toEqual([]);
      expect(out.refused).toEqual([
        'own lookup: DemoNetworkRefusedError',
        'Resolver: DemoNetworkRefusedError',
        'promises.Resolver: DemoNetworkRefusedError',
        'lookupService: DemoNetworkRefusedError',
        'promises.lookupService: DemoNetworkRefusedError',
        'eval worker thread: DemoNetworkRefusedError',
      ]);
      expect(out.thread).toEqual({ outcome: 'DemoNetworkRefusedError', leaks: [] });
    },
    TIMEOUT_MS
  );

  it(
    'refuses fetch, net, DNS and UDP off this machine, lets loopback through, leaks nothing',
    async () => {
      const probe = path.join(tmp, 'probe.mjs');
      fs.writeFileSync(probe, PROBE);
      const result = await run(process.execPath, ['--import', TSX_LOADER, probe], tmp, {}, '');

      expect({ code: result.code, stderr: result.code === 0 ? '' : result.stderr }).toEqual({
        code: 0,
        stderr: '',
      });
      const out = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}') as {
        leaks: string[];
        refused: string[];
        local: string;
        report: { allowed: string[]; refused: string[] };
      };
      expect(out.leaks).toEqual([]);
      expect(out.refused).toEqual([
        'fetch https: DemoNetworkRefusedError',
        'fetch ip: DemoNetworkRefusedError',
        'net.connect: DemoNetworkRefusedError',
        'dns.lookup: DemoNetworkRefusedError',
        'dns.promises.lookup: DemoNetworkRefusedError',
        'dns.resolve4: DemoNetworkRefusedError',
        'udp: DemoNetworkRefusedError',
      ]);
      expect(out.local).toBe('local ok');
      expect(out.report.refused).toHaveLength(7);
      expect(out.report.allowed.every((a) => a.startsWith('127.0.0.1:'))).toBe(true);
      expect(result.stderr).toMatch(
        /\[demo-net-guard\] probe: 1 loopback connection\(s\).*7 refused/
      );
    },
    TIMEOUT_MS
  );
});
