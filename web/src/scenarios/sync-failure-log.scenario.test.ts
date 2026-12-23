// @vitest-environment node
/**
 * Scenario (DECISIONS #125) — a sync fails, the terminal is gone, and the log file must
 * say why without holding a single credential value.
 *
 * End to end through the REAL server path: `startSyncJob` spawns the REAL worker
 * (`scripts/sync-cli.ts`, the shared `workerCommand`), hands it the fake-credentials bundle on
 * stdin, folds its events and reads its stderr; the real log file writes it all. The only fakes
 * are the project root (a temp directory whose `node_modules` and `scripts` link to this
 * checkout, so the worker can start from it) and YNAB: a loopback server, reached through the
 * test-only `YNAB_SYNC_TEST_YNAB_BASE_URL` (DECISIONS #73), that refuses the token and ECHOES it
 * in its error, the way an upstream body can. Setup fails before any account is fetched, so no
 * bank and no browser is ever involved.
 */
import http from 'node:http';
import path from 'node:path';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
// Outside demo mode the code root (where the worker script is) is the project root.
vi.mock('@/lib/project-root', () => ({
  getProjectRoot: () => current.root,
  getCodeRoot: () => current.root,
}));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { configureServerLogFile } from '@/lib/server-boot';
import { loadCredentials, __resetCredentialStateForTests } from '@/lib/credentials';
import { startSyncJob, getJob, __resetJobsForTests } from '@/lib/sync-jobs';
import { configureLogFile, flushLogFile } from '@sync/log-file';
import { readableLog } from '@sync/test-support';
import { LOG_FILE_RELATIVE_PATH } from '@sync/log-path';
import { clearRegisteredSecretValues } from '@sync/redact';

/** This checkout's root, which the scenario root links its `node_modules` and `scripts` to. */
const REPO = path.resolve(__dirname, '../../..');

/** An invented YNAB account id, in the UUID shape `config/accounts.schema.json` requires. */
const ACCOUNT_ID = 'a1b2c3d4-0000-4000-8000-000000007101';

/** The fake-credentials bundle's values (`makeFakeBundle` in `web/src/lib/credentials.ts`). */
const FAKE_VALUES = ['fake-test-token', 'fake-password'];

interface FakeYnab {
  baseUrl: string;
  sawToken: () => boolean;
  close: () => Promise<void>;
}

/** A YNAB that answers every request 401 and quotes the bearer token back in its detail. */
async function startRefusingYnab(): Promise<FakeYnab> {
  let sawToken = false;
  const server = http.createServer((req, res) => {
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (token === FAKE_VALUES[0]) sawToken = true;
    res.writeHead(401, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ error: { id: '401', detail: `The token ${token} is not valid` } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    sawToken: () => sawToken,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

/** The worker's finished timing reports (`data/sync-timings/<stamp>_<id>.json`), never a temp file. */
async function timingReports(root: string): Promise<string[]> {
  const names = await readdir(path.join(root, 'data', 'sync-timings')).catch(() => [] as string[]);
  return names.filter((name) => /^\d{4}-.*\.json$/.test(name));
}

/** Poll (real timers) until `check` is true, or fail after `ms`. */
async function until(check: () => Promise<boolean> | boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('scenario: a failed sync is diagnosable from the log file alone', () => {
  let s: Scenario;
  let ynab: FakeYnab;

  beforeEach(async () => {
    s = await makeScenario(current);
    // The scenario clock fakes Date; the polling below needs the real one.
    vi.useRealTimers();
    await symlink(path.join(REPO, 'node_modules'), path.join(s.root, 'node_modules'), 'dir');
    await symlink(path.join(REPO, 'scripts'), path.join(s.root, 'scripts'), 'dir');
    await s.writeConfig('accounts.json', {
      budgetName: 'Scenario Budget',
      mappings: [
        {
          ynabAccountId: ACCOUNT_ID,
          ynabAccountName: 'Max - 7101 (A)',
          provider: 'max',
          itemName: 'Fake-Item',
        },
      ],
    });
    ynab = await startRefusingYnab();
    vi.stubEnv('YNAB_SYNC_FAKE_CREDENTIALS', '1');
    vi.stubEnv('YNAB_SYNC_TEST_YNAB_BASE_URL', ynab.baseUrl);
    vi.stubEnv('SYNC_STAGGER_MS', '0');
    __resetCredentialStateForTests();
    await loadCredentials();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await flushLogFile();
    configureLogFile(null);
    __resetJobsForTests();
    __resetCredentialStateForTests();
    clearRegisteredSecretValues();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await ynab.close();
    await cleanupScenario(s);
  });

  /** Start a one-account sync and wait for the job to end and the worker's last line to land. */
  async function failedSync(logged: () => Promise<string>): Promise<string> {
    const { jobId } = await startSyncJob([ACCOUNT_ID], { months: 1 });
    await until(() => getJob(jobId)?.status !== 'running', 45_000);
    // The worker's exit is the last thing the server records of a job.
    await until(async () => (await logged()).includes('worker.exited'), 15_000);
    return jobId;
  }

  it('says which account failed and why, carries the worker output, and holds no credential value', async () => {
    configureServerLogFile();
    const logPath = path.join(s.root, LOG_FILE_RELATIVE_PATH);
    const logged = async (): Promise<string> => {
      await flushLogFile();
      return readableLog(await readFile(logPath, 'utf-8').catch(() => ''));
    };

    const jobId = await failedSync(logged);
    const text = await logged();

    expect(ynab.sawToken()).toBe(true); // the token was really in play
    expect(getJob(jobId)?.accounts[0]?.phase).toBe('error');
    // The screen keeps YNAB's words, without the token they quote; the log keeps none of them.
    expect(getJob(jobId)?.accounts[0]?.error?.message).toContain(
      'The token [redacted] is not valid'
    );
    expect(text).toContain(
      `server job=${jobId} info job.started: [sync] job started: 1 account(s) (max)`
    );
    expect(text).toMatch(
      new RegExp(
        `server job=${jobId} warn job\\.account_failed \\[JOB_ACCOUNT_FAILED\\]: \\[sync\\] account ${ACCOUNT_ID} \\(max\\) failed \\[\\w+\\]: ` +
          `YNAB API error \\(401\\): \\[YNAB's text left out\\]`
      )
    );
    expect(text).toContain(
      `server job=${jobId} info job.completed: [sync] job done: 0 account(s) synced, 1 failed`
    );
    expect(text).toContain(`worker job=${jobId} stderr: [sync] timings`);
    for (const value of FAKE_VALUES) expect(text).not.toContain(value);
  }, 90_000);

  it('a log directory that cannot be written leaves the sync exactly as it was', async () => {
    await mkdir(path.join(s.root, 'data'), { recursive: true });
    await writeFile(path.join(s.root, 'data', 'logs'), 'a file where the directory should be');
    configureServerLogFile();

    const { jobId } = await startSyncJob([ACCOUNT_ID], { months: 1 });
    await until(() => getJob(jobId)?.status !== 'running', 45_000);
    // The worker writes its timing report after its last event. Wait for it, or the cleanup can
    // remove the scenario root while the worker is still writing into it (ENOTEMPTY, seen once).
    // The log cannot be the signal here: this test makes it unwritable.
    await until(async () => (await timingReports(s.root)).length > 0, 15_000);
    await flushLogFile();

    const job = getJob(jobId);
    expect(job?.status).toBe('done');
    expect(job?.accounts[0]?.phase).toBe('error');
    expect(job?.accounts[0]?.error?.message).toContain('YNAB API error (401)');
  }, 90_000);
});
