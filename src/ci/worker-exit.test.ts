import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { addDaysYmd, israelYmd } from '../sync/calendar.js';
import {
  DEMO_ENV,
  DEMO_YNAB_TOKEN,
  DEMO_YNAB_URL_ENV,
  demoCredentialBundle,
} from '../sync/demo-mode.js';
import { isWorkerChildReport, type JobSpec, type SyncEvent } from '../sync/sync-events.js';
import { workerRecordOf } from '../sync/test-support/index.js';
import type { ProviderTransaction } from '../sync/types.js';
import { workerCommand } from '../sync/worker-command.js';
import { workerEnv } from '../sync/worker-env.js';
import { createDemoRoot, demoAccountsConfig } from '../demo/demo-root.js';
import { createDemoYnabModel } from '../demo/demo-ynab.js';
import { startYnabStandIn, type YnabStandIn } from '../demo/ynab-stand-in.js';

/**
 * A finished sync worker ends at once (DECISIONS #132).
 *
 * A job is busy until its worker process has closed (DECISIONS #76), so a worker that outlives
 * its `all-done` holds up the next sync. A real run once left the worker alive for about 40 s
 * after `all-done`, with no children and no sockets. The worker used to end by returning from
 * `main` and letting the event loop drain, so any timer still armed in the process kept it
 * alive. The scraper library leaves them armed: its `waitUntil` races the wait against a
 * timeout it never clears, so the timeout's timer runs on after the wait succeeded (Hapoalim's
 * post-login redirect wait is 120 s), and a wait that timed out keeps polling until its test
 * passes or throws.
 *
 * These run REAL processes on real timers:
 *   - the real worker (`scripts/sync-cli.ts`, spawned with the server's own `workerCommand`) in
 *     demo mode: the demo bank (`src/demo/demo-bank.ts`) is the fake bank and the demo's
 *     stand-in YNAB on 127.0.0.1 the fake YNAB, so nothing leaves this machine. Its last account
 *     shares the login of the one before it. A preload arms the timer the library leaves after a
 *     sign-in, with the library's own `waitUntil`.
 *   - a child that writes far more than a pipe holds and then calls `exitWhenFlushed`, to show
 *     that the explicit exit loses no line of stdout or stderr.
 * Jest's timeout cannot fail a wait that is too long but finishes, so the times are measured
 * with `performance.now()`.
 *
 * Repo root = `process.cwd()` (as in the other `src/ci` tests).
 */

const ROOT = process.cwd();
const WORKER = workerCommand(ROOT);
/** `--import <file URL of tsx's loader>`: what the worker command loads before the script. */
const TSX_IMPORT = WORKER.args.slice(0, 2);
/** A child still running after this is killed, and the test fails on its result. */
const SPAWN_TIMEOUT_MS = 45_000;
const TEST_TIMEOUT_MS = SPAWN_TIMEOUT_MS + 15_000;
/** How long the library's leftover timer runs after the job starts. */
const LEFTOVER_TIMER_MS = 20_000;
/** "Within a second or two" of its last event, as a lingering worker never is. */
const PROMPT_EXIT_MS = 2_000;

let tmp: string;
const liveGroups = new Set<number>();

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-exit-'));
});

afterEach(() => {
  for (const pid of liveGroups) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  liveGroups.clear();
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

type BankRow = Pick<ProviderTransaction, 'description'>;

interface Line {
  text: string;
  /** `performance.now()` when the line reached the test. */
  at: number;
}

interface Closed {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: Line[];
  stderr: string;
  /** `performance.now()` at the child's `close`: it has exited and its pipes are drained. */
  closedAt: number;
  timedOut: boolean;
}

/** Leave stdout unread until `until()` holds, or for `maxMs` at most. */
interface StdoutHold {
  until(): boolean;
  maxMs: number;
}

/**
 * Spawn `command args` in a process group of its own, as the server spawns the worker, and
 * collect its stdout lines with their arrival times. With `holdStdout`, stdout is not read until
 * the hold ends, so the child's writes queue up behind a full pipe. Stderr is always read.
 */
function runChild(
  command: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; stdin?: string; holdStdout?: StdoutHold }
): Promise<Closed> {
  const child = spawn(command, args, {
    cwd: opts.cwd,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: opts.env,
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error('child failed to spawn');
  liveGroups.add(pid);
  const stdout: Line[] = [];
  let partial = '';
  let stderr = '';
  let timedOut = false;
  const readStdout = (): void => {
    child.stdout.on('data', (chunk: Buffer) => {
      partial += chunk.toString('utf8');
      let nl: number;
      while ((nl = partial.indexOf('\n')) >= 0) {
        stdout.push({ text: partial.slice(0, nl), at: performance.now() });
        partial = partial.slice(nl + 1);
      }
    });
  };
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const hold = opts.holdStdout;
  if (hold === undefined) readStdout();
  else {
    const giveUpAt = performance.now() + hold.maxMs;
    const poll = (): void => {
      if (hold.until() || performance.now() > giveUpAt) readStdout();
      else setTimeout(poll, 20);
    };
    poll();
  }
  child.stdin.on('error', () => undefined);
  child.stdin.end(opts.stdin ?? '');
  const killer = setTimeout(() => {
    timedOut = true;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }, SPAWN_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    child.on('error', (err) => {
      clearTimeout(killer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      const closedAt = performance.now();
      clearTimeout(killer);
      liveGroups.delete(pid);
      if (partial !== '') stdout.push({ text: partial, at: closedAt });
      resolve({ code, signal, stdout, stderr, closedAt, timedOut });
    });
  });
}

describe('the real worker, when its job is done', () => {
  let standIn: YnabStandIn;
  let root: string;
  let spec: JobSpec;
  let leftoverTimer: string;
  const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
  const JOB_ID = '3f2b0c1e-0000-4000-8000-000000007101';

  /** The demo accounts in this job, in order: three banks, and two cards on one login last. */
  const JOB = [
    'Checking (OZ)', // OneZero: the API bank
    'Max - 7103 (Alex)', // Max
    'Visa Cal - 7101 (Alex)', // Visa Cal, login Demo-VisaCal: signs in
    'Visa Cal - 7102 (Sam)', // the same login: shares that sign-in, never signs in itself
  ];

  beforeAll(async () => {
    const today = israelYmd(Date.now());
    standIn = await startYnabStandIn({
      model: createDemoYnabModel(today),
      token: DEMO_YNAB_TOKEN,
    });
    root = await createDemoRoot({ checkoutRoot: ROOT, ynabBaseUrl: standIn.baseUrl, parent: tmp });
    const mappings = demoAccountsConfig().mappings;
    const bundle = demoCredentialBundle();
    spec = {
      jobId: JOB_ID,
      traceparent: `00-${TRACE_ID}-00f067aa0ba902b7-01`,
      budgetId: 'last-used',
      sessionsDir: path.join(root, 'data', 'sessions'),
      historySinceDate: addDaysYmd(today, -540),
      // The server's `SYNC_STAGGER_MS` knob reaches the worker as this; short, so a pause
      // could not hide behind the leftover timer.
      staggerMs: 300,
      showBrowser: false,
      accounts: JOB.map((name) => {
        const m = mappings.find((x) => x.ynabAccountName === name);
        if (!m) throw new Error(`no demo account named ${name}`);
        return {
          ynabAccountId: m.ynabAccountId ?? '',
          ynabAccountName: name,
          provider: m.provider ?? '',
          ...(m.itemName !== undefined ? { itemName: m.itemName } : {}),
          ...(m.providerAccountNumber !== undefined
            ? { providerAccountNumber: m.providerAccountNumber }
            : {}),
          startDate: addDaysYmd(today, -30),
        };
      }),
      credentials: {
        ynabAccessToken: DEMO_YNAB_TOKEN,
        banks: Object.fromEntries(
          Object.entries(bundle.banks).map(([item, entry]) => [item, entry.fields])
        ),
      },
    };
    // What the library leaves behind after a sign-in whose redirect came at once: its own
    // `waitForRedirect` → `waitUntil`, the wait already over, the timeout still armed.
    leftoverTimer = path.join(tmp, 'leftover-timer.cjs');
    const waiting = path.join(ROOT, 'node_modules/israeli-bank-scrapers/lib/helpers/waiting.js');
    fs.writeFileSync(
      leftoverTimer,
      [
        `const { waitUntil } = require(${JSON.stringify(waiting)});`,
        `waitUntil(() => Promise.resolve(true), 'waiting for redirect', ${LEFTOVER_TIMER_MS}, 1000);`,
        '',
      ].join('\n')
    );
  });

  afterAll(async () => {
    await standIn.close();
  });

  it(
    'exits within a second or two of all-done, though the scraper library left a timer armed',
    async () => {
      const startedAt = performance.now();
      const result = await runChild(WORKER.command, ['--require', leftoverTimer, ...WORKER.args], {
        cwd: root,
        env: workerEnv(
          {
            PATH: process.env.PATH ?? '',
            HOME: process.env.HOME ?? os.tmpdir(),
            TZ: 'Asia/Jerusalem',
          },
          {
            // The demo root check compares against the temp directory the server hands on.
            TMPDIR: os.tmpdir(),
            [DEMO_ENV]: '1',
            [DEMO_YNAB_URL_ENV]: standIn.baseUrl,
          }
        ),
        stdin: JSON.stringify(spec),
      });

      expect({
        timedOut: result.timedOut,
        code: result.code,
        stderr: result.code === 0 ? '' : result.stderr.slice(-3000),
      }).toEqual({ timedOut: false, code: 0, stderr: '' });
      const events = result.stdout
        .map((l) => ({ event: JSON.parse(l.text) as unknown, at: l.at }))
        .filter((t) => !isWorkerChildReport(t.event)) as Array<{ event: SyncEvent; at: number }>;
      const allDone = events.find((t) => t.event.type === 'all-done');
      if (!allDone) throw new Error('the worker wrote no all-done');

      // Every account finished, the card on the shared login with the rows of its own card.
      const ids = spec.accounts.map((a) => a.ynabAccountId);
      const doneOf = (id: string): SyncEvent | undefined =>
        events.find((t) => t.event.type === 'account-done' && t.event.accountId === id)?.event;
      expect(ids.map((id) => doneOf(id)?.type)).toEqual(ids.map(() => 'account-done'));
      expect(doneOf(ids[3] ?? '')?.fetched).toBeGreaterThan(0);
      // No account waited: each bank signs in once, and the last card shares the sign-in
      // before it, so it never pauses and never says it does (DECISIONS #99, #103).
      expect(events.filter((t) => t.event.type === 'waiting')).toEqual([]);
      // The job itself was quick, so the leftover timer was still armed when it ended...
      expect(allDone.at - startedAt).toBeLessThan(LEFTOVER_TIMER_MS - 5_000);
      // ...and the worker did not wait for it.
      expect(result.closedAt - allDone.at).toBeLessThan(PROMPT_EXIT_MS);

      // What it logged (DECISIONS #173): records on stderr, each in the trace of the request.
      const records = result.stderr.split('\n').flatMap((line) => workerRecordOf(line) ?? []);
      expect(new Set(records.map((r) => r.traceId))).toEqual(new Set([TRACE_ID]));
      const steps = (event: string): string[] =>
        records.filter((r) => r.event === event).map((r) => String(r.attrs?.step));
      expect(steps('worker.step_started')).toEqual(
        expect.arrayContaining(['job', 'setup', 'account', 'fetch', 'match', 'write'])
      );
      // Every step that began has ended: the rule by which a killed worker's last step is found.
      const ended = steps('worker.step_ended');
      for (const step of steps('worker.step_started')) expect(ended).toContain(step);
      expect(records.filter((r) => r.event === 'match.completed')).toHaveLength(JOB.length);
      const calls = records.filter((r) => r.event === 'ynab.call');
      expect(calls.map((r) => r.attrs?.path)).toContain('/budgets/{budget}/payees');
      // Each call sits under a step, not beside it.
      const spans = new Set(records.map((r) => r.spanId));
      for (const call of calls) expect(spans).toContain(call.spanId);

      // The session file leads back to the run.
      const sessionId = events.find((t) => t.event.type === 'session')?.event.sessionId ?? '';
      const session = JSON.parse(
        fs.readFileSync(path.join(root, 'data', 'sessions', `${sessionId}.json`), 'utf8')
      ) as { traceId?: string; jobId?: string };
      expect(session).toMatchObject({ traceId: TRACE_ID, jobId: JOB_ID });

      // And no row reached the log: no name a bank or the budget gave, no amount.
      const { newTransactions } = session as { newTransactions?: { provider: BankRow }[] };
      const described = (newTransactions ?? []).map((row) => row.provider.description);
      expect(described.length).toBeGreaterThan(0);
      for (const text of [...described, ...JOB]) expect(result.stderr).not.toContain(text);
    },
    TEST_TIMEOUT_MS
  );
});

describe('exitWhenFlushed in a real child', () => {
  /** Far more than a pipe holds (16 to 64 KiB), on each stream. */
  const LINES = 20_000;
  const PAD = 'x'.repeat(100);

  /**
   * The child: write every line to stdout and stderr, record how much is still queued in the
   * process (`queuedFile`), arm a timer that would hold the process for a minute, then end
   * through `exitWhenFlushed`, as `scripts/sync-cli.ts` does.
   */
  const writeChild = (queuedFile: string): string => {
    const file = path.join(tmp, 'flush-child.mjs');
    const lifecycle = pathToFileURL(path.join(ROOT, 'src/sync/worker-lifecycle.ts')).href;
    fs.writeFileSync(
      file,
      [
        "import fs from 'node:fs';",
        `import { exitWhenFlushed } from ${JSON.stringify(lifecycle)};`,
        `for (let i = 0; i < ${LINES}; i++) {`,
        `  process.stdout.write('out ' + i + ' ${PAD}\\n');`,
        `  process.stderr.write('err ' + i + ' ${PAD}\\n');`,
        '}',
        `fs.writeFileSync(${JSON.stringify(queuedFile)}, String(process.stdout.writableLength));`,
        'setTimeout(() => {}, 60_000);',
        'exitWhenFlushed(0, { streams: [process.stdout, process.stderr], exit: (code) => process.exit(code) });',
        '',
      ].join('\n')
    );
    return file;
  };

  const expected = (prefix: string): string[] =>
    Array.from({ length: LINES }, (_, i) => `${prefix} ${i} ${PAD}`);

  it(
    'loses no line of stdout or stderr behind a full pipe, and never waits for a leftover timer',
    async () => {
      const queuedFile = path.join(tmp, 'queued.txt');
      const result = await runChild(process.execPath, [...TSX_IMPORT, writeChild(queuedFile)], {
        cwd: tmp,
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? os.tmpdir() },
        // Nobody reads stdout until the child has written everything and is about to exit, so
        // what the pipe cannot hold is still queued inside the child when it asks to exit.
        holdStdout: { until: () => fs.existsSync(queuedFile), maxMs: 10_000 },
      });

      expect({ timedOut: result.timedOut, code: result.code, signal: result.signal }).toEqual({
        timedOut: false,
        code: 0,
        signal: null,
      });
      // The test is only worth something if output was queued when the exit was asked for. A
      // pipe write is asynchronous on macOS and Linux: about 2 MB is still queued here.
      const queued = Number(fs.readFileSync(queuedFile, 'utf8'));
      expect(queued).toBeGreaterThan(1_000_000);
      const out = result.stdout.map((l) => l.text);
      const err = result.stderr.split('\n').filter((l) => l !== '');
      // Compared by count and ends first, so a failure prints three numbers, not 40,000 lines.
      expect([out.length, out[0], out.at(-1)]).toEqual([
        LINES,
        expected('out')[0],
        expected('out').at(-1),
      ]);
      expect([err.length, err[0], err.at(-1)]).toEqual([
        LINES,
        expected('err')[0],
        expected('err').at(-1),
      ]);
      expect(out).toEqual(expected('out'));
      expect(err).toEqual(expected('err'));
    },
    TEST_TIMEOUT_MS
  );
});
