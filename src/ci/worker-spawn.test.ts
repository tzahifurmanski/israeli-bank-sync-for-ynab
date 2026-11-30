import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { applyEvent, initJobState } from '../sync/job-state.js';
import { isWorkerChildReport, type JobSpec, type SyncEvent } from '../sync/sync-events.js';
import { workerCommand } from '../sync/worker-command.js';
import { PPID_POLL_MS } from '../sync/worker-lifecycle.js';
import { YNAB_BASE_URL_ENV } from '../sync/ynab-base-url.js';
import { isWorkerEnvName, workerEnv } from '../sync/worker-env.js';

/**
 * Spawned-worker smoke test.
 *
 * `scripts/sync-cli.ts` is the only place Puppeteer runs and the only session creator, and every
 * other test replaces the process boundary with a fake (`sync-jobs.test.ts` mocks `spawn`). This
 * file runs the REAL worker the way `web/src/lib/sync-jobs.ts` does (the shared `workerCommand`:
 * `node --import <tsx loader> scripts/sync-cli.ts`, JobSpec JSON on stdin, detached, stdio pipes)
 * and checks what only a real process can show: tsx can load the worker's `.js`-suffixed import
 * graph, the stdin contract, the exit codes, the process-lifetime rules of `worker-lifecycle.ts`
 * (a stagger must keep the process alive; an `unref()`'d stagger timer once let a real worker
 * exit 0 mid-wait), the process topology (the spawned process IS the worker, so a cancel's
 * SIGTERM reaches it once and its parent is the server), and that nothing from stdin is echoed
 * back.
 *
 * ⚠️ OFFLINE BY CONSTRUCTION. `runSyncJob` calls YNAB (history, categories, payees, accounts)
 * BEFORE it looks at `spec.accounts`. So the child's env carries `YNAB_SYNC_TEST_YNAB_BASE_URL`
 * pointing at a fake YNAB on 127.0.0.1 (this file's `startFakeYnab`), which is the ONLY host the
 * worker can reach: `src/sync/ynab-base-url.ts` rejects any other value before a request is
 * made. Accounts use an unknown provider (`nobank`): `fetchWindowVia` throws a classified
 * `unknown` error for it before `scraper.fetchTransactions`, so no scraper call, no browser and
 * no `op`. The one exception is the stand-in-browser describe at the end: it runs the real `max`
 * scraper with `PUPPETEER_EXECUTABLE_PATH` pointing at a stand-in that Puppeteer can never
 * connect to, and fails closed on any other launch (see there). Nothing but this file's explicit
 * child env is passed (no parent environment).
 *
 * Repo root = `process.cwd()` (as in the other `src/ci` tests; `npm run test:sync` runs from it).
 */

const ROOT = process.cwd();
/** Exactly what the server spawns (`web/src/lib/sync-jobs.ts` calls the same function). */
const WORKER = workerCommand(ROOT);

/** Hard ceiling per spawn; the child's process group is SIGKILLed when it is hit. */
const SPAWN_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = SPAWN_TIMEOUT_MS + 10_000;

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Fake YNAB (loopback only)
// ---------------------------------------------------------------------------

interface FakeRequest {
  method: string;
  /** Path including the query string. */
  path: string;
  /** Whether an Authorization header was sent; its value is never kept. */
  hasAuth: boolean;
}

interface FakeYnab {
  baseUrl: string;
  requests: FakeRequest[];
  close(): Promise<void>;
}

/** What the worker is expected to ask for before its accounts loop (budget `last-used`). */
const EXPECTED_YNAB_PATHS = [
  '/v1/budgets/last-used/accounts',
  '/v1/budgets/last-used/categories',
  '/v1/budgets/last-used/payees',
  '/v1/budgets/last-used/transactions?since_date=2026-01-01',
];

const YNAB_BODIES: Record<string, unknown> = {
  '/v1/budgets/last-used/accounts': { data: { accounts: [] } },
  '/v1/budgets/last-used/categories': { data: { category_groups: [] } },
  '/v1/budgets/last-used/payees': { data: { payees: [] } },
  '/v1/budgets/last-used/transactions?since_date=2026-01-01': { data: { transactions: [] } },
};

function startFakeYnab(): Promise<FakeYnab> {
  const requests: FakeRequest[] = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    requests.push({
      method: req.method ?? '',
      path: url,
      hasAuth: Boolean(req.headers.authorization),
    });
    const body = req.method === 'GET' ? YNAB_BODIES[url] : undefined;
    // `Connection: close` so a pooled keep-alive socket can never hold the worker open.
    res.setHeader('Connection', 'close');
    if (body === undefined) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { detail: 'unexpected request' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('fake YNAB has no port'));
        return;
      }
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        requests,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Spawning the real worker
// ---------------------------------------------------------------------------

interface WorkerResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  timedOut: boolean;
}

interface TimedEvent {
  event: SyncEvent;
  /** `performance.now()` when the line reached the test. */
  at: number;
}

interface RunningWorker {
  /** The process the test spawned: the worker itself, or (`underStandInServer`) the stand-in. */
  pid: number;
  /** Parsed stdout lines with arrival times, in order. */
  events: TimedEvent[];
  /** True once the process has closed. */
  exited(): boolean;
  /** Resolves with the first event matching `pred` (already seen or future). */
  waitForEvent(pred: (e: SyncEvent) => boolean): Promise<TimedEvent>;
  signalGroup(signal: NodeJS.Signals): void;
  done: Promise<WorkerResult>;
}

/** Process groups spawned by the running test; killed in `afterEach` whatever happened. */
const liveGroups = new Set<number>();

function killGroup(pid: number, signal: NodeJS.Signals = 'SIGKILL'): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // already gone
  }
}

/**
 * A stand-in for the web server: it spawns the worker with the shared `workerCommand`, hands it
 * the TEST's stdio pipes and then just stays alive, so the test can kill the "server" and watch
 * what the orphaned worker does. Unlike the server it keeps the worker in its own process group,
 * so the test's group kill reaps both; the ppid poll does not depend on the group. CommonJS,
 * run with `node -e`.
 */
const STAND_IN_SERVER = `
const { spawn } = require('node:child_process');
const { command, args } = JSON.parse(process.argv[1]);
spawn(command, args, { stdio: 'inherit' });
setInterval(() => {}, 60000);
`;

/**
 * The process that actually RUNS `sync-cli.ts`: `pid` itself, or the deepest descendant whose
 * command line names the script. A supervisor (the `tsx` CLI) also names it, so this walks
 * down to the leaf that executes it.
 */
function processRunningWorker(pid: number): number {
  const rows = execFileSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] ?? '' }));
  let current = pid;
  for (;;) {
    const next = rows.find((r) => r.ppid === current && r.command.includes('sync-cli.ts'));
    if (!next) return current;
    current = next.pid;
  }
}

/**
 * Spawn the real worker like the server does, feed it `stdin`. `underStandInServer` puts a
 * stand-in server process between the test and the worker (see `STAND_IN_SERVER`).
 */
function startWorker(
  stdin: string,
  cwd: string,
  extraEnv: Record<string, string> = {},
  opts: { underStandInServer?: boolean } = {}
): RunningWorker {
  const started = performance.now();
  // Minimal explicit env: nothing that could authenticate anywhere, no parent env. Built by the
  // server's own allow-list (DECISIONS #130), which throws on a name it would not pass: every
  // real-worker run here shows that what the worker needs survives it.
  const env = workerEnv(
    { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? os.tmpdir(), TZ: 'Asia/Jerusalem' },
    extraEnv
  );
  const [command, args] = opts.underStandInServer
    ? [process.execPath, ['-e', STAND_IN_SERVER, JSON.stringify(WORKER)]]
    : [WORKER.command, WORKER.args];
  const child = spawn(command, args, {
    cwd,
    detached: true, // own process group, as the server spawns it
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error('worker failed to spawn');
  liveGroups.add(pid);

  let stdout = '';
  let stderr = '';
  let partial = '';
  let timedOut = false;
  let closed = false;
  const events: TimedEvent[] = [];
  const waiters: Array<{ pred: (e: SyncEvent) => boolean; resolve: (t: TimedEvent) => void }> = [];

  const killer = setTimeout(() => {
    timedOut = true;
    killGroup(pid);
  }, SPAWN_TIMEOUT_MS);

  child.stdout.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    stdout += text;
    partial += text;
    let nl: number;
    while ((nl = partial.indexOf('\n')) >= 0) {
      const line = partial.slice(0, nl).trim();
      partial = partial.slice(nl + 1);
      if (line === '') continue;
      const timed: TimedEvent = { event: JSON.parse(line) as SyncEvent, at: performance.now() };
      events.push(timed);
      for (const w of waiters.filter((x) => x.pred(timed.event))) {
        w.resolve(timed);
        waiters.splice(waiters.indexOf(w), 1);
      }
    }
  });
  child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
  child.stdin.on('error', () => undefined); // EPIPE if the worker died before reading

  const done = new Promise<WorkerResult>((resolve, reject) => {
    child.on('error', (err) => {
      clearTimeout(killer);
      reject(err);
    });
    // 'close' (not 'exit'): fires once stdio is drained, so stdout/stderr are complete. Under
    // a stand-in server that is when the WORKER exits: it holds the pipes it inherited.
    child.on('close', (code, signal) => {
      clearTimeout(killer);
      closed = true;
      killGroup(pid); // reap any stray grandchild
      liveGroups.delete(pid);
      resolve({ code, signal, stdout, stderr, elapsedMs: performance.now() - started, timedOut });
    });
  });
  child.stdin.end(stdin);

  return {
    pid,
    events,
    exited: () => closed,
    waitForEvent: (pred) => {
      const seen = events.find((t) => pred(t.event));
      if (seen) return Promise.resolve(seen);
      return new Promise((resolve) => waiters.push({ pred, resolve }));
    },
    signalGroup: (signal) => killGroup(pid, signal),
    done,
  };
}

const runWorker = (
  stdin: string,
  cwd: string,
  extraEnv: Record<string, string> = {}
): Promise<WorkerResult> => startWorker(stdin, cwd, extraEnv).done;

/** Every stdout line must be a SyncEvent envelope the server's reducer can fold. */
function foldStdout(
  stdout: string,
  accounts: Array<{ accountId: string; name: string; provider: string }> = []
): { events: SyncEvent[]; state: ReturnType<typeof initJobState> } {
  const events: SyncEvent[] = [];
  let state = initJobState('smoke', accounts);
  for (const line of stdout.split('\n').filter((l) => l.trim() !== '')) {
    const event = JSON.parse(line) as SyncEvent;
    expect(event.v).toBe(1);
    expect(typeof event.type).toBe('string');
    expect(typeof event.accountId).toBe('string');
    events.push(event);
    state = applyEvent(state, event);
  }
  return { events, state };
}

const TOKEN = 'zq7Kp3Xv'; // short: V8 quotes only ~10 chars around a JSON.parse error position
const UNKNOWN_PROVIDER = 'nobank';

function recentDay(): string {
  return new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10);
}

function makeSpec(sessionsDir: string, accountIds: string[], staggerMs = 0): JobSpec {
  return {
    budgetId: 'last-used',
    sessionsDir,
    historySinceDate: '2026-01-01',
    staggerMs,
    showBrowser: false,
    accounts: accountIds.map((id) => ({
      ynabAccountId: id,
      ynabAccountName: `Name ${id}`,
      provider: UNKNOWN_PROVIDER,
      startDate: recentDay(),
    })),
    credentials: {
      ynabAccessToken: TOKEN,
      banks: { Max: { username: 'smoke-user', password: TOKEN } },
    },
  };
}

const trackedAccounts = (
  ids: string[]
): Array<{ accountId: string; name: string; provider: string }> =>
  ids.map((id) => ({ accountId: id, name: `Name ${id}`, provider: UNKNOWN_PROVIDER }));

describe('the real sync worker (spawned via tsx, like sync-jobs.ts)', () => {
  let tmp: string;
  let sessionsDir: string;
  let fake: FakeYnab;

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-spawn-'));
    sessionsDir = path.join(tmp, 'sessions');
    fs.mkdirSync(sessionsDir);
    fake = await startFakeYnab();
  });

  afterEach(async () => {
    for (const pid of liveGroups) killGroup(pid);
    liveGroups.clear();
    // Every request the worker made was one of the expected, authenticated GETs.
    for (const r of fake.requests) {
      expect(r.method).toBe('GET');
      expect(EXPECTED_YNAB_PATHS).toContain(r.path);
      expect(r.hasAuth).toBe(true);
    }
    await fake.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const env = (): Record<string, string> => ({ [YNAB_BASE_URL_ENV]: fake.baseUrl });

  it(
    'rejects non-JSON stdin: exit 1, a generic stderr line, no events, nothing echoed',
    async () => {
      const sentinel = 'SENTINEL-garbage-4f9c2a';
      const result = await runWorker(`{ not json ${sentinel}`, tmp, env());

      expect(result.timedOut).toBe(false);
      expect(result.signal).toBeNull();
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('invalid JobSpec JSON on stdin');
      expect(result.stdout).toBe('');
      expect(result.stdout + result.stderr).not.toContain(sentinel);
      expect(foldStdout(result.stdout).events).toEqual([]);
      expect(fs.readdirSync(sessionsDir)).toEqual([]);
      expect(fake.requests).toEqual([]);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'rejects a JSON spec without a YNAB token before building any client, echoing nothing',
    async () => {
      const sentinel = 'SENTINEL-notoken-81d0b7';
      const result = await runWorker(
        JSON.stringify({ note: sentinel, sessionsDir, accounts: [], credentials: { banks: {} } }),
        tmp,
        env()
      );

      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('missing or empty credentials.ynabAccessToken');
      expect(result.stdout).toBe('');
      expect(result.stdout + result.stderr).not.toContain(sentinel);
      expect(fs.readdirSync(sessionsDir)).toEqual([]);
      expect(fake.requests).toEqual([]);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'fails loud on a broken provider-rules file BEFORE any YNAB call: one config job-error, exit 0, nothing echoed',
    async () => {
      // The worker reads rules from `<cwd>/config`; the file holds the token at the JSON error
      // position, so V8's error text (which quotes a snippet) would carry a registered secret.
      // The message says where the file breaks instead, and never quotes it (DECISIONS #122).
      fs.mkdirSync(path.join(tmp, 'config'));
      fs.writeFileSync(path.join(tmp, 'config', 'provider-rules.json'), `{"x": ${TOKEN}`);

      const result = await runWorker(JSON.stringify(makeSpec(sessionsDir, ['a1'])), tmp, env());

      expect(result.timedOut).toBe(false);
      expect(result.signal).toBeNull();
      expect(result.code).toBe(0);
      const { events, state } = foldStdout(result.stdout, trackedAccounts(['a1']));
      expect(events).toEqual([
        {
          v: 1,
          accountId: '',
          type: 'job-error',
          errorType: 'config',
          message: expect.stringMatching(
            /^config\/provider-rules\.json is not valid JSON at line 1, column 7: unexpected character\. Edit config\/provider-rules\.json/
          ) as unknown as string,
        },
      ]);
      expect(state.status).toBe('error');
      expect(state.error?.type).toBe('config');
      expect(state.accounts.map((a) => [a.accountId, a.phase, a.error?.type])).toEqual([
        ['a1', 'error', 'config'],
      ]);
      expect(result.stdout + result.stderr).not.toContain(TOKEN);
      expect(result.stdout + result.stderr).not.toContain('smoke-user');
      expect(fs.readdirSync(sessionsDir)).toEqual([]);
      expect(fake.requests).toEqual([]);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'refuses a non-loopback YNAB base URL before any request, without echoing it or the token',
    async () => {
      const result = await runWorker(JSON.stringify(makeSpec(sessionsDir, ['a1'])), tmp, {
        [YNAB_BASE_URL_ENV]: 'https://api.ynab.com/v1',
      });

      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(YNAB_BASE_URL_ENV);
      expect(result.stdout + result.stderr).not.toContain('api.ynab.com');
      expect(result.stdout + result.stderr).not.toContain(TOKEN);
      expect(result.stdout).toBe('');
      expect(fake.requests).toEqual([]); // and the real API was never contacted either
    },
    TEST_TIMEOUT_MS
  );

  it(
    'a spec with zero accounts builds the YNAB context, emits all-done and exits 0',
    async () => {
      const result = await runWorker(JSON.stringify(makeSpec(sessionsDir, [])), tmp, env());

      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(0);
      const { events, state } = foldStdout(result.stdout);
      expect(events).toEqual([{ v: 1, accountId: '', type: 'all-done' }]);
      expect(state.status).toBe('done');
      expect(result.stdout + result.stderr).not.toContain(TOKEN);
      expect(fs.readdirSync(sessionsDir)).toEqual([]);
      expect(fake.requests.map((r) => r.path).sort()).toEqual([...EXPECTED_YNAB_PATHS].sort());
    },
    TEST_TIMEOUT_MS
  );

  it(
    'an unknown provider fails each account before any scraper call: one classified account-error each, then all-done',
    async () => {
      const ids = ['a1', 'a2'];
      const result = await runWorker(JSON.stringify(makeSpec(sessionsDir, ids)), tmp, env());

      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(0);
      const { events, state } = foldStdout(result.stdout, trackedAccounts(ids));
      expect(
        events.map((e) => `${e.accountId || '-'}:${e.type}:${e.phase ?? e.errorType ?? ''}`)
      ).toEqual([
        'a1:phase:connect',
        'a1:phase:fetch',
        'a1:account-error:config',
        'a2:phase:connect',
        'a2:phase:fetch',
        'a2:account-error:config',
        '-:all-done:',
      ]);
      expect(events.filter((e) => e.type === 'account-error').map((e) => e.message)).toEqual([
        `The app cannot sync provider "${UNKNOWN_PROVIDER}" yet. Edit config/accounts.json: remove this account, or map it to a provider the app supports.`,
        `The app cannot sync provider "${UNKNOWN_PROVIDER}" yet. Edit config/accounts.json: remove this account, or map it to a provider the app supports.`,
      ]);
      expect(state.status).toBe('done');
      expect(state.accounts.map((a) => [a.accountId, a.phase, a.error?.type])).toEqual([
        ['a1', 'error', 'config'],
        ['a2', 'error', 'config'],
      ]);
      expect(result.stdout + result.stderr).not.toContain(TOKEN);
      expect(fs.readdirSync(sessionsDir)).toEqual([]); // failed accounts write no session
      // Only the four once-per-run context requests: no per-account history GET was reached.
      expect(fake.requests.map((r) => r.path).sort()).toEqual([...EXPECTED_YNAB_PATHS].sort());
    },
    TEST_TIMEOUT_MS
  );

  describe('the same-provider stagger', () => {
    const STAGGER_MS = 1500;
    const ids = ['a1', 'a2'];

    /** Start a two-account run and wait until a1 has failed (a2 is then in its stagger). */
    const startPastA1 = async (
      staggerMs: number,
      opts: { underStandInServer?: boolean } = {}
    ): Promise<{ worker: RunningWorker; firstFailed: TimedEvent }> => {
      const worker = startWorker(
        JSON.stringify(makeSpec(sessionsDir, ids, staggerMs)),
        tmp,
        env(),
        opts
      );
      // A failed first account still leaves the provider "seen", so the second one staggers.
      const firstFailed = await worker.waitForEvent(
        (e) => e.type === 'account-error' && e.accountId === 'a1'
      );
      return { worker, firstFailed };
    };

    /**
     * A cancel during a2's stagger: a1 failed, a2 waited (DECISIONS #103), a2 cancelled, then
     * all-done.
     */
    const expectCancelledDuringStagger = (result: WorkerResult): void => {
      const { events, state } = foldStdout(result.stdout, trackedAccounts(ids));
      expect(events.map((e) => `${e.accountId || '-'}:${e.type}`).slice(-4)).toEqual([
        'a1:account-error',
        'a2:waiting',
        'a2:cancelled',
        '-:all-done',
      ]);
      expect(state.status).toBe('cancelled');
      expect(state.accounts.map((a) => a.phase)).toEqual(['error', 'error']);
    };

    it(
      'keeps the process alive through the stagger and exits by itself afterwards',
      async () => {
        const { worker, firstFailed } = await startPastA1(STAGGER_MS);
        await sleepMs(500);
        expect(performance.now() - firstFailed.at).toBeGreaterThanOrEqual(490);
        expect(worker.exited()).toBe(false); // an unref'd stagger timer would have let it exit

        const result = await worker.done;
        expect(result.timedOut).toBe(false);
        expect(result.code).toBe(0);
        const secondStarted = worker.events.find(
          (t) => t.event.accountId === 'a2' && t.event.type === 'phase'
        );
        expect(secondStarted).toBeDefined();
        expect(secondStarted!.at - firstFailed.at).toBeGreaterThanOrEqual(STAGGER_MS - 100);
        expect(result.elapsedMs).toBeGreaterThanOrEqual(STAGGER_MS);
        const { events, state } = foldStdout(result.stdout, trackedAccounts(ids));
        expect(events.at(-1)).toEqual({ v: 1, accountId: '', type: 'all-done' });
        expect(events.filter((e) => e.type === 'account-error').map((e) => e.accountId)).toEqual(
          ids
        );
        expect(state.status).toBe('done');
      },
      TEST_TIMEOUT_MS
    );

    it(
      'SIGTERM during the stagger cancels: the pending account is cancelled, the run finishes cleanly',
      async () => {
        const { worker } = await startPastA1(10_000);
        await sleepMs(200);
        const signalledAt = performance.now();
        worker.signalGroup('SIGTERM'); // the server signals the whole group (`cancelJob`)

        const result = await worker.done;
        expect(result.timedOut).toBe(false);
        // The sleep wakes at once; far sooner than the 10 s stagger or the 1.5 s grace.
        expect(performance.now() - signalledAt).toBeLessThan(5_000);
        expectCancelledDuringStagger(result);
        expect(result.stderr).toContain('received SIGTERM');
        expect(result.code).toBe(0); // run() finished on its own, so no forced 130 exit
      },
      TEST_TIMEOUT_MS
    );

    // The next two pin the process topology: the spawned process IS the worker, never a
    // supervisor such as the `tsx` CLI, which once turned this cancel into exit 143 on a
    // CPU-starved runner and hid the server from the ppid poll (DECISIONS #81).

    it(
      'a cancel that finds the worker descheduled still ends in its own clean exit, never a kill',
      async () => {
        const { worker } = await startPastA1(10_000);
        // SIGSTOP makes the starved scheduler certain: the worker cannot answer for 300 ms,
        // five times the old supervisor's SIGKILL deadline.
        const runner = processRunningWorker(worker.pid);
        process.kill(runner, 'SIGSTOP');
        try {
          worker.signalGroup('SIGTERM');
          await sleepMs(300);
        } finally {
          try {
            process.kill(runner, 'SIGCONT');
          } catch {
            // already gone: the assertions below say why
          }
        }

        const result = await worker.done;
        expect(result.timedOut).toBe(false);
        expectCancelledDuringStagger(result);
        expect(result.stderr).toContain('received SIGTERM');
        expect(result.signal).toBeNull();
        expect(result.code).toBe(0);
        expect(runner).toBe(worker.pid); // no process sits between the server and the worker
      },
      TEST_TIMEOUT_MS
    );

    it(
      'notices the server died: an orphaned worker cancels itself within the ppid poll, long before the stagger ends',
      async () => {
        const { worker } = await startPastA1(15_000, { underStandInServer: true });
        const killedAt = performance.now();
        process.kill(worker.pid, 'SIGKILL'); // a server killed outright never runs its exit hook

        const result = await worker.done; // closes when the WORKER exits (it holds the pipes)
        expect(result.timedOut).toBe(false);
        expect(result.stderr).toContain('parent process died');
        expectCancelledDuringStagger(result);
        // One poll interval plus scheduling slack; the stagger alone would take 15 s.
        expect(performance.now() - killedAt).toBeLessThan(PPID_POLL_MS + 5_000);
      },
      TEST_TIMEOUT_MS
    );
  });

  // Puppeteer (`@puppeteer/browsers`' launch) spawns the browser DETACHED on POSIX, so it leads a
  // process group of its own and the server's group kill of the worker never reaches it, and a
  // SIGKILLed worker runs none of Puppeteer's handlers. What ends that browser, possibly signed in
  // to a bank: EOF on its pipe (DECISIONS #85), and as the backstop the server's kill of the group
  // the worker reported (DECISIONS #84). This drives the REAL worker, scraper and Puppeteer, with
  // a stand-in executable in Chromium's place.
  //
  // ⚠️ OFFLINE: the stand-in never answers on its pipe (fd 4) and never prints "DevTools
  // listening on …", so Puppeteer never gets past its first command, let alone navigates. Belt
  // and braces: HOME and PUPPETEER_CACHE_DIR are empty temp directories, so if
  // `PUPPETEER_EXECUTABLE_PATH` were ever ignored no real Chrome is found and the launch throws.
  describe('the browser a SIGKILLed worker leaves behind', () => {
    interface StandIn {
      pid: number;
      helperPid: number;
      userDataDir: string | undefined;
      /** Its command line after the executable: what Puppeteer launched it with. */
      args: string[];
      /** The NAMES of its environment (never the values): what the worker handed on. */
      envKeys: string[];
    }

    /**
     * A stand-in "Chromium": starts a helper, records both pids and its arguments, then idles.
     *
     * `readsPipe` models Chrome with `--remote-debugging-pipe` (DECISIONS #85): it reads fd 3, and
     * on EOF ends its helper, records why in `<file>.exit` (`eof`, or `error:<code>`) and exits.
     * Without the flag it ignores fd 3, like Chrome on a WebSocket port. `readsPipe: false` never
     * reads it: a browser too wedged to notice the worker's death.
     */
    function writeStandInBrowser(
      dir: string,
      { readsPipe }: { readsPipe: boolean }
    ): {
      path: string;
      started: () => Promise<StandIn>;
      recorded: () => StandIn | undefined;
      exitReason: () => string | undefined;
    } {
      const file = path.join(dir, 'standin-browser.cjs');
      const record = `${file}.json`;
      const exitRecord = `${file}.exit`;
      fs.writeFileSync(
        file,
        [
          `#!${process.execPath}`,
          "const { spawn } = require('child_process');",
          "const fs = require('fs');",
          "const net = require('net');",
          'const args = process.argv.slice(2);',
          "const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
          ...(readsPipe
            ? [
                "if (args.includes('--remote-debugging-pipe')) {",
                '  const shutdown = (why) => {',
                `    fs.writeFileSync(${JSON.stringify(exitRecord)}, why);`,
                "    helper.kill('SIGKILL');",
                '    process.exit(0);',
                '  };',
                // Throws (and the stand-in never records its start) when fd 3 is not open.
                '  const pipe = new net.Socket({ fd: 3, readable: true, writable: false });',
                "  pipe.on('end', () => shutdown('eof'));",
                "  pipe.on('error', (e) => shutdown('error:' + e.code));",
                '  pipe.resume();',
                '}',
              ]
            : []),
          "const userDataDir = args.find((a) => a.startsWith('--user-data-dir='))?.slice(16);",
          // Written whole, then renamed: the tests read this file as soon as it exists, and a
          // plain write shows an empty file first (a reader then failed on "Unexpected end of
          // JSON input"; a stand-in killed between the two steps would leave it empty for good).
          `fs.writeFileSync(${JSON.stringify(`${record}.tmp`)}, JSON.stringify({ pid: process.pid, helperPid: helper.pid, userDataDir, args, envKeys: Object.keys(process.env) }));`,
          `fs.renameSync(${JSON.stringify(`${record}.tmp`)}, ${JSON.stringify(record)});`,
          'setInterval(() => {}, 1000);',
          '',
        ].join('\n'),
        { mode: 0o755 }
      );
      const exitReason = (): string | undefined =>
        fs.existsSync(exitRecord) ? fs.readFileSync(exitRecord, 'utf8') : undefined;
      const recorded = (): StandIn | undefined =>
        fs.existsSync(record)
          ? (JSON.parse(fs.readFileSync(record, 'utf8')) as StandIn)
          : undefined;
      const started = async (): Promise<StandIn> => {
        await waitUntil(
          () => fs.existsSync(record),
          SPAWN_TIMEOUT_MS,
          'the stand-in browser start'
        );
        return recorded() as StandIn;
      };
      return { path: file, started, recorded, exitReason };
    }

    /**
     * `ps -o <field>= -p <pid>`, trimmed; '' when there is no such process (ps exits 1). This
     * describe needs `ps` (procps on Linux): any other failure, such as a missing binary, throws.
     */
    function psField(pid: number, field: 'stat' | 'pgid' | 'command'): string {
      try {
        return execFileSync('ps', ['-o', `${field}=`, '-p', String(pid)], {
          encoding: 'utf8',
        }).trim();
      } catch (error) {
        if ((error as { status?: unknown }).status === 1) return '';
        throw error;
      }
    }

    /** Running, and not a zombie waiting to be reaped. */
    function isRunning(pid: number): boolean {
      try {
        process.kill(pid, 0);
      } catch {
        return false; // gone: no `ps` needed
      }
      return !psField(pid, 'stat').startsWith('Z');
    }

    async function waitUntil(check: () => boolean, ms: number, what: string): Promise<void> {
      const deadline = performance.now() + ms;
      while (!check()) {
        if (performance.now() > deadline) throw new Error(`no ${what} within ${ms} ms`);
        await sleepMs(50);
      }
    }

    /**
     * The real worker on one `max` account (a browser provider), the stand-in as its Chromium.
     * `browserTmp` is its `PUPPETEER_TMP_DIR`, as the server gives each worker one of its own
     * (`sync-jobs.ts` rule 12).
     */
    function startBrowserWorker(standInPath: string): {
      worker: RunningWorker;
      browserTmp: string;
    } {
      const home = fs.mkdtempSync(path.join(tmp, 'home-'));
      const browserTmp = fs.mkdtempSync(path.join(tmp, 'browser-tmp-'));
      const spec = makeSpec(sessionsDir, ['browser-acct']);
      const browserSpec: JobSpec = {
        ...spec,
        accounts: spec.accounts.map((a) => ({ ...a, provider: 'max' })),
      };
      const worker = startWorker(JSON.stringify(browserSpec), tmp, {
        ...env(),
        HOME: home,
        PUPPETEER_CACHE_DIR: home,
        PUPPETEER_EXECUTABLE_PATH: standInPath,
        PUPPETEER_TMP_DIR: browserTmp,
      });
      return { worker, browserTmp };
    }

    /**
     * Waits for the worker's report of the browser it launched, and checks it is the stand-in,
     * reported once, leading a process group that is not the worker's.
     */
    async function reportedStandIn(
      worker: RunningWorker,
      standIn: { started: () => Promise<StandIn> }
    ): Promise<StandIn> {
      const reports = (): Array<{ type: string; pid: unknown }> =>
        worker.events.map((t) => t.event as unknown).filter(isWorkerChildReport);
      // Fail closed: whatever the worker launched is reaped by afterEach, and must be the
      // stand-in. A real Chrome (if a library ever ignored the env) fails here, at once.
      await waitUntil(() => reports().length > 0, SPAWN_TIMEOUT_MS, 'child-spawned report');
      const launched = Number(reports()[0]?.pid);
      liveGroups.add(launched);
      expect(psField(launched, 'command')).toContain('standin-browser.cjs');

      const browser = await standIn.started();
      expect(reports()).toEqual([{ v: 1, type: 'child-spawned', pid: browser.pid }]);
      // The real launch path made it the leader of a group that is not the worker's.
      expect(psField(browser.pid, 'pgid')).toBe(String(browser.pid));
      expect(psField(worker.pid, 'pgid')).toBe(String(worker.pid));
      return browser;
    }

    /**
     * A stand-in that started but was never reported (the reporter broken) is not in liveGroups:
     * end it by its own record. (Its profile is under `tmp`, which afterEach removes.)
     */
    function cleanUpStandIn(standIn: { recorded: () => StandIn | undefined }): void {
      const browser = standIn.recorded();
      if (browser && isRunning(browser.pid)) killGroup(browser.pid);
    }

    it(
      'over the pipe Puppeteer was told to use, the browser and its helper end with a SIGKILLed worker, with nothing signalling them',
      async () => {
        const standIn = writeStandInBrowser(tmp, { readsPipe: true });
        const { worker, browserTmp } = startBrowserWorker(standIn.path);
        try {
          const browser = await reportedStandIn(worker, standIn);
          // `WORKER_BROWSER_ARGS` reached `puppeteer.launch`, which then used no port.
          expect(browser.args).toContain('--remote-debugging-pipe');
          expect(browser.args.filter((a) => a.startsWith('--remote-debugging-port'))).toEqual([]);
          expect(isRunning(browser.pid)).toBe(true); // fd 3 was open: it is reading its pipe
          // The browser inherits the worker's environment: the allow-list and nothing else
          // (DECISIONS #130), with the per-job profile directory in it.
          expect(browser.envKeys.filter((k) => !isWorkerEnvName(k))).toEqual([]);
          expect(browser.envKeys).toContain('PUPPETEER_TMP_DIR');
          // Puppeteer made the browser's temporary profile inside the worker's PUPPETEER_TMP_DIR.
          const profile = browser.userDataDir ?? '';
          expect(path.dirname(profile)).toBe(browserTmp);
          expect(path.basename(profile)).toMatch(/^puppeteer_dev_chrome_profile-/);

          worker.signalGroup('SIGKILL'); // the server's escalation after KILL_GRACE_MS
          const result = await worker.done;
          expect(result.signal).toBe('SIGKILL');

          // Nothing here signals the browser's group. The kernel closed the dead worker's end of
          // fd 3, and the browser shut down on that EOF.
          await waitUntil(
            () => !isRunning(browser.pid) && !isRunning(browser.helperPid),
            5_000,
            'end of the browser group after its pipe closed'
          );
          liveGroups.delete(browser.pid); // gone: afterEach must not signal a freed group id
          expect(standIn.exitReason()).toBe('eof');
          // Puppeteer's own cleanup never ran in the SIGKILLed worker: the profile is still there.
          // The server removes the whole PUPPETEER_TMP_DIR when the worker closes (rule 12).
          expect(fs.existsSync(profile)).toBe(true);
        } finally {
          cleanUpStandIn(standIn);
        }
      },
      TEST_TIMEOUT_MS
    );

    it(
      'the worker reports the browser it launched; one too wedged to read its pipe survives a SIGKILL of the worker group, and dies with its own',
      async () => {
        const standIn = writeStandInBrowser(tmp, { readsPipe: false });
        const { worker } = startBrowserWorker(standIn.path);
        try {
          const browser = await reportedStandIn(worker, standIn);

          worker.signalGroup('SIGKILL'); // the server's escalation after KILL_GRACE_MS
          const result = await worker.done;
          expect(result.signal).toBe('SIGKILL');

          // The group kill took the worker and left its browser and helper running.
          expect(isRunning(browser.pid)).toBe(true);
          expect(isRunning(browser.helperPid)).toBe(true);

          // The backstop's kill: the reported pid's GROUP, as sync-jobs.ts does when the worker
          // closes (DECISIONS #84).
          process.kill(-browser.pid, 'SIGKILL');
          await waitUntil(
            () => !isRunning(browser.pid) && !isRunning(browser.helperPid),
            5_000,
            'end of the browser group after its kill'
          );
          liveGroups.delete(browser.pid); // gone: afterEach must not signal a freed group id
        } finally {
          cleanUpStandIn(standIn);
        }
      },
      TEST_TIMEOUT_MS
    );
  });
});
