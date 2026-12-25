import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { EventEmitter } from 'events';
import type { SpawnOptions } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CredentialsNotLoadedError } from '@credentials/types';
import type { SyncAccountMapping, SyncAccountsResult } from './accounts-config';
import { jobErrorEvent, type SyncEvent, type WorkerChildReport } from '@sync/sync-events';
import { splitDateRange, maxMonthsForProvider, syncLookbackStart } from '@sync/sync-windows';
import { workerCommand } from '@sync/worker-command';
import { isWorkerEnvName } from '@sync/worker-env';
import { oneZeroJwt, itemAt, logRecordsOf, readableLog, sessionSummary } from '@sync/test-support';
import { SYNC_MONTHS_MAX } from './sync-months';
import { getProjectRoot } from './project-root';
import { createDemoRoot } from '../../../src/demo/demo-root';
import { configureLogFile, flushLogFile, workerRecordLine } from '@sync/log-file';
import type { LogRecord } from '@sync/log-record';
import { newTrace, runWithTrace, traceFromHeader } from '@sync/trace-context';
import { LOG_FILE_NAME } from '@sync/log-path';
import { OneZeroClientCertError } from 'israeli-bank-scrapers/lib/scrapers/one-zero-client-cert.js';

// Mock every I/O boundary `sync-jobs.ts` talks to: the child-process spawn, the
// account config loader, the in-memory credential bundle accessors, and redact.ts's
// registry — so these tests exercise the REAL job-registry/credential-building logic
// without spawning a real process, reading real config, or touching 1Password.
const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  loadSyncAccounts: vi.fn(),
  getYnabToken: vi.fn(),
  getBankCredentialsMap: vi.fn(),
  redact: vi.fn((s: string) => s),
  registerSecretValues: vi.fn(),
  prepareOneZeroClientCert: vi.fn(),
  listSessions: vi.fn(),
  closeSupersededSessionsFor: vi.fn(),
  requireYnabAcknowledged: vi.fn(),
}));

vi.mock('child_process', () => ({ spawn: mocks.spawn, default: { spawn: mocks.spawn } }));
vi.mock('./accounts-config', () => ({ loadSyncAccounts: mocks.loadSyncAccounts }));
// The OneZero certificate check reads a real file (its own test covers that); a no-op here
// unless a test makes it throw (DECISIONS #119).
vi.mock('./onezero-client-cert', () => ({
  prepareOneZeroClientCert: mocks.prepareOneZeroClientCert,
}));
vi.mock('./session-store', () => ({
  listSessions: mocks.listSessions,
  closeSupersededSessionsFor: mocks.closeSupersededSessionsFor,
}));
// YNAB's third-party notice (DECISIONS #158): acknowledged unless a test says otherwise.
vi.mock('./ynab-acknowledgement', () => ({
  requireYnabAcknowledged: mocks.requireYnabAcknowledged,
}));
vi.mock('./credentials', () => ({
  getYnabToken: mocks.getYnabToken,
  getBankCredentialsMap: mocks.getBankCredentialsMap,
}));
// Only the two code routes ask it, and it reaches `op`'s runner, which needs `child_process`.
vi.mock('./login-source', () => ({ unchangedLogin: vi.fn() }));
vi.mock('@sync/redact', () => ({
  redact: mocks.redact,
  registerSecretValues: mocks.registerSecretValues,
  // Same shape as the real one, routed through the mocked `redact` so its call assertions hold.
  describeError: (error: unknown) =>
    mocks.redact(error instanceof Error ? error.message : String(error)),
}));

import {
  startSyncJob,
  getJob,
  getRunningJob,
  cancelJob,
  buildJobCredentials,
  orderAccountsForSync,
  killRunningJobs,
  pruneJobs,
  SyncAlreadyRunningError,
  runningJobKind,
  JOB_TTL_MS,
  MAX_STAGGER_MS,
  __resetJobsForTests,
  __setLifecycleTimingsForTests,
  ONEZERO_NEEDS_CODE_MESSAGE,
  ONEZERO_NO_TOKEN_MESSAGE,
  MAX_WORKER_CHILDREN,
  NO_REQUESTED_ACCOUNTS_MESSAGE,
  notConfiguredMessage,
  STDOUT_LINE_CAP_CHARS,
  WAITING_SESSION_REFUSAL,
} from './sync-jobs';
import { ACCOUNTS_CONFIG_LOCK, sharedWriteLock } from './write-lock';
import {
  markOneZeroTokenFresh,
  oneZeroTokenState,
  __resetOneZeroTokenFreshnessForTests,
} from './onezero-token-freshness';
import { subscribeNotifications, __resetNotificationSubscribersForTests } from './notifications';
import type { SyncNotification } from '@sync/notifications';

interface FakeChild extends EventEmitter {
  /** An EventEmitter so a test can raise the stream's 'error' event, plus the `end` spy the spec assertions read. */
  stdin: EventEmitter & { end: ReturnType<typeof vi.fn> };
  stdout: EventEmitter;
  stderr: EventEmitter;
  pid: number;
}

function makeFakeChild(pid = 4242): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = pid;
  return child;
}

const MAPPING_HAPOALIM: SyncAccountMapping = {
  ynabAccountId: 'acct-1',
  ynabAccountName: 'Checking - Poalim',
  provider: 'hapoalim',
};

const MAPPING_ONEZERO: SyncAccountMapping = {
  ynabAccountId: 'acct-2',
  ynabAccountName: 'Checking - One Zero',
  provider: 'oneZero',
};

const MAPPING_ISRACARD: SyncAccountMapping = {
  ynabAccountId: 'acct-3',
  ynabAccountName: 'Isracard-7107',
  provider: 'isracard',
  itemName: 'Isracard-Alex',
};

const MAPPING_MAX: SyncAccountMapping = {
  ynabAccountId: 'acct-4',
  ynabAccountName: 'Max-7104',
  provider: 'max',
};

// Worker child reports; `pid: unknown` so a test can send what a broken worker might.
const spawned = (pid: unknown): WorkerChildReport =>
  ({ v: 1, type: 'child-spawned', pid }) as WorkerChildReport;
const exited = (pid: unknown): WorkerChildReport =>
  ({ v: 1, type: 'child-exited', pid }) as WorkerChildReport;

/** Write `SyncEvent`s (and child reports) to the fake child's stdout the way the real CLI does: NDJSON lines. */
function emitEvents(child: FakeChild, events: ReadonlyArray<SyncEvent | WorkerChildReport>) {
  child.stdout.emit('data', Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n'));
}

/**
 * Drive a running fake job to a clean terminal state the way the real CLI ends:
 * account-done per account, all-done, then the process closes.
 */
function finishJob(child: FakeChild, accountIds: string[]) {
  emitEvents(child, [
    ...accountIds.map((accountId): SyncEvent => ({
      v: 1,
      accountId,
      type: 'account-done',
      fetched: 1,
      matched: 1,
      neu: 0,
      pending: 0,
    })),
    { v: 1, accountId: '', type: 'all-done' },
  ]);
  child.emit('close', 0, null);
}

/**
 * Start a job with a fake spawned child, seeding a YNAB token + a bank-credentials map wide
 * enough for both Hapoalim and OneZero mappings (harmless overkill for a Hapoalim-only job).
 * Shared by the "worker exit" and "cancelJob" describes below.
 */
async function startJobWithFakeChild(
  mappings: SyncAccountMapping[],
  { pid, ...opts }: { pid?: number } & NonNullable<Parameters<typeof startSyncJob>[1]> = {}
) {
  mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings });
  mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
  mocks.getBankCredentialsMap.mockReturnValue({
    Hapoalim: { userCode: 'U', password: 'P' },
    OneZero: { email: 'E', password: 'P2', otpLongTermToken: 'TOKEN', phoneNumber: 'N' },
  });
  // OneZero is this file's generic second account: give it an unused token, so it
  // reaches the worker like any other provider (the gate has its own describe below).
  markOneZeroTokenFresh('OneZero');
  const child = makeFakeChild(pid);
  mocks.spawn.mockReturnValue(child);
  const { jobId } = await startSyncJob(
    mappings.map((m) => m.ynabAccountId),
    opts
  );
  return { child, jobId };
}

beforeEach(() => {
  __resetJobsForTests();
  __resetOneZeroTokenFreshnessForTests();
  mocks.spawn.mockReset();
  mocks.loadSyncAccounts.mockReset();
  mocks.getYnabToken.mockReset();
  mocks.getBankCredentialsMap.mockReset();
  mocks.redact.mockReset();
  mocks.redact.mockImplementation((s: string) => s);
  mocks.registerSecretValues.mockReset();
  mocks.prepareOneZeroClientCert.mockReset();
  mocks.listSessions.mockReset();
  mocks.listSessions.mockResolvedValue([]);
  mocks.closeSupersededSessionsFor.mockReset();
  mocks.closeSupersededSessionsFor.mockResolvedValue([]);
  mocks.requireYnabAcknowledged.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// The last test in this file can leave a real `process.on('exit', killRunningJobs)`
// registered on the vitest worker process, with a synthetic pid still in the
// registry — harmless, but a side effect from this file must not outlive it.
afterAll(() => {
  __resetJobsForTests();
});

describe('buildJobCredentials', () => {
  it('filters banks to only the items the job accounts need', () => {
    const result = buildJobCredentials(
      [{ ynabAccountName: 'Checking - Poalim', provider: 'hapoalim' }],
      'YNAB_TOKEN',
      {
        Hapoalim: { userCode: 'U', password: 'P' },
        Isracard: { id: 'I', card6Digits: '123456', password: 'P2' }, // unrelated — not needed
      }
    );

    expect(result).toEqual({
      ynabAccessToken: 'YNAB_TOKEN',
      banks: { Hapoalim: { userCode: 'U', password: 'P' } },
    });
  });

  it('dedupes multiple accounts that share one 1Password item', () => {
    const result = buildJobCredentials(
      [
        { ynabAccountName: 'Isracard-7107', provider: 'isracard', itemName: 'Isracard-Alex' },
        { ynabAccountName: 'Isracard-7108', provider: 'isracard', itemName: 'Isracard-Alex' },
      ],
      'YNAB_TOKEN',
      { 'Isracard-Alex': { id: 'I', card6Digits: '123456', password: 'P' } }
    );

    expect(Object.keys(result.banks)).toEqual(['Isracard-Alex']);
  });

  it('throws, naming the item, when a resolved item is missing from the bank map', () => {
    expect(() =>
      buildJobCredentials(
        [{ ynabAccountName: 'Checking - Poalim', provider: 'hapoalim', itemName: 'MissingItem' }],
        'TOKEN',
        {}
      )
    ).toThrow(/MissingItem/);
  });

  it('collects ALL missing items into one error, naming every one of them', () => {
    expect(() =>
      buildJobCredentials(
        [
          { ynabAccountName: 'Checking - Poalim', provider: 'hapoalim', itemName: 'MissingA' },
          { ynabAccountName: 'Isracard - Alex', provider: 'isracard', itemName: 'MissingB' },
        ],
        'TOKEN',
        {}
      )
    ).toThrow(/MissingA.*MissingB/);
  });

  it('dedupes one missing item shared by multiple accounts — named exactly once', () => {
    let message = '';
    try {
      buildJobCredentials(
        [
          { ynabAccountName: 'Isracard-7107', provider: 'isracard', itemName: 'Isracard-Alex' },
          { ynabAccountName: 'Isracard-7108', provider: 'isracard', itemName: 'Isracard-Alex' },
        ],
        'TOKEN',
        {}
      );
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message.match(/Isracard-Alex/g)).toHaveLength(1);
  });

  it('throws immediately, naming the provider and account, for an unresolvable provider', () => {
    expect(() =>
      buildJobCredentials(
        [{ ynabAccountName: 'Weird Account', provider: 'not-a-real-provider' }],
        'TOKEN',
        {}
      )
    ).toThrow(/not-a-real-provider.*Weird Account/);
  });
});

describe('orderAccountsForSync', () => {
  const acct = (provider: string, id: string) => ({ provider, id });

  it('moves interactive (hapoalim, isracard) accounts first, keeping each partition stable', () => {
    const input = [
      acct('max', '1'),
      acct('isracard', '2'),
      acct('hapoalim', '3'),
      acct('isracard', '4'),
      acct('visaCal', '5'),
    ];
    expect(orderAccountsForSync(input).map((a) => a.id)).toEqual(['2', '3', '4', '1', '5']);
  });

  it('keeps multiple interactive accounts in their original relative order', () => {
    const input = [acct('hapoalim', '1'), acct('max', '2'), acct('hapoalim', '3')];
    expect(orderAccountsForSync(input).map((a) => a.id)).toEqual(['1', '3', '2']);
  });

  it('returns the input array unchanged (identity) when nothing is interactive', () => {
    const input = [acct('max', '1'), acct('oneZero', '2')];
    expect(orderAccountsForSync(input)).toBe(input);
  });
});

describe("startSyncJob and YNAB's third-party notice (DECISIONS #158)", () => {
  it.each(['sync', 'check'] as const)(
    'a %s refuses before it reserves a job: no job, no config read, no credentials, no spawn',
    async (kind) => {
      const refusal = new Error('not acknowledged');
      mocks.requireYnabAcknowledged.mockImplementation(() => {
        throw refusal;
      });

      await expect(startSyncJob(['acct-1'], { kind })).rejects.toBe(refusal);

      expect(runningJobKind()).toBeNull();
      expect(mocks.loadSyncAccounts).not.toHaveBeenCalled();
      expect(mocks.getYnabToken).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
    }
  );
});

describe('startSyncJob', () => {
  it('a mixed request: the configured account syncs, the missing one is a config error from the first status response (DECISIONS #122)', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [MAPPING_HAPOALIM] });
    mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
    mocks.getBankCredentialsMap.mockReturnValue({
      Hapoalim: { userCode: 'U', password: 'P' },
    });
    const fakeChild = makeFakeChild();
    mocks.spawn.mockReturnValue(fakeChild);

    const { jobId } = await startSyncJob(['acct-1', 'does-not-exist', 'does-not-exist']);

    // Only the configured account reaches the worker.
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    const written = itemAt(fakeChild.stdin.end.mock.calls, 0)[0] as string;
    const spec = JSON.parse(written) as { accounts: { ynabAccountId: string }[] };
    expect(spec.accounts.map((a) => a.ynabAccountId)).toEqual(['acct-1']);

    // The first status: the missing account is already failed, once, with no invented name or
    // provider; the configured one is queued and the job is running.
    const job = getJob(jobId);
    expect(job?.status).toBe('running');
    expect(job?.error).toBeUndefined();
    expect(job?.accounts).toEqual([
      {
        accountId: 'acct-1',
        name: 'Checking - Poalim',
        provider: 'hapoalim',
        phase: 'queued',
        fetched: 0,
      },
      {
        accountId: 'does-not-exist',
        phase: 'error',
        fetched: 0,
        error: { type: 'config', message: notConfiguredMessage('does-not-exist') },
      },
    ]);
    expect(notConfiguredMessage('x')).toBe(
      'This account (x) is not in config/accounts.json. Edit it, or sync from the dashboard, ' +
        'which lists what is configured.'
    );

    finishJob(fakeChild, ['acct-1']);
    expect(getJob(jobId)?.status).toBe('done');
    expect(getJob(jobId)?.accounts.map((a) => [a.accountId, a.phase])).toEqual([
      ['acct-1', 'done'],
      ['does-not-exist', 'error'],
    ]);
  });

  it('a second tab attaching through the 409 sees the missing account failed, not queued', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [MAPPING_HAPOALIM] });
    mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
    mocks.getBankCredentialsMap.mockReturnValue({ Hapoalim: { userCode: 'U', password: 'P' } });
    mocks.spawn.mockReturnValue(makeFakeChild());
    const { jobId } = await startSyncJob(['acct-1', 'gone-1']);

    const attach = await startSyncJob(['acct-1', 'gone-1']).catch((e: unknown) => e);

    expect(attach).toBeInstanceOf(SyncAlreadyRunningError);
    expect((attach as SyncAlreadyRunningError).jobId).toBe(jobId);
    expect(getJob(jobId)?.accounts.find((a) => a.accountId === 'gone-1')).toMatchObject({
      phase: 'error',
      error: { type: 'config', message: notConfiguredMessage('gone-1') },
    });
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });

  it('a job-level config error, never a silently "done" job, when none of the requested ids is configured (DECISIONS #122)', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [MAPPING_HAPOALIM] });

    const { jobId } = await startSyncJob(['nope-1', 'nope-2']);

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.getYnabToken).not.toHaveBeenCalled();
    const job = getJob(jobId);
    expect(job?.status).toBe('error');
    expect(job?.accounts).toEqual([]);
    expect(job?.error).toEqual({ type: 'config', message: NO_REQUESTED_ACCOUNTS_MESSAGE });
    expect(NO_REQUESTED_ACCOUNTS_MESSAGE).toContain('config/accounts.json');
  });

  it('fails fast (no spawn) when credentials are not loaded, surfacing the message per-account', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [MAPPING_HAPOALIM] });
    mocks.getYnabToken.mockImplementation(() => {
      throw new CredentialsNotLoadedError();
    });

    const { jobId } = await startSyncJob(['acct-1']);

    expect(mocks.spawn).not.toHaveBeenCalled();
    const job = getJob(jobId);
    // A job-level error of its own type, credentials, never config (DECISIONS #122).
    expect(job?.status).toBe('error');
    expect(job?.accounts).toEqual([]);
    expect(job?.error).toEqual({
      type: 'auth',
      message: 'credentials not loaded — unlock 1Password and retry',
    });
  });

  it('fails fast (no spawn) when a needed credential item is missing from the bank map', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [MAPPING_HAPOALIM] });
    mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
    mocks.getBankCredentialsMap.mockReturnValue({}); // no "Hapoalim" entry

    const { jobId } = await startSyncJob(['acct-1']);

    expect(mocks.spawn).not.toHaveBeenCalled();
    const job = getJob(jobId);
    expect(job?.status).toBe('error');
    expect(job?.error?.type).toBe('auth');
    expect(job?.error?.message).toMatch(/Hapoalim/);
  });

  it('spawns exactly workerCommand, the one definition the real-process tests run (DECISIONS #81)', async () => {
    await startJobWithFakeChild([MAPPING_HAPOALIM]);

    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = mocks.spawn.mock.calls[0] as [
      string,
      string[],
      Record<string, unknown>,
    ];
    const root = getProjectRoot();
    expect({ command, args }).toEqual(workerCommand(root));
    expect(options).toMatchObject({ cwd: root, detached: true });
  });

  it('in demo mode, spawns the worker from the checkout, in the temporary data root (DECISIONS #129)', async () => {
    const checkout = getProjectRoot();
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-jobs-demo-'));
    try {
      const root = await createDemoRoot({
        checkoutRoot: process.cwd(),
        ynabBaseUrl: 'http://127.0.0.1:4100',
        parent,
      });
      vi.stubEnv('YNAB_SYNC_DEMO', '1');
      vi.stubEnv('YNAB_SYNC_PROJECT_ROOT', root);
      await startJobWithFakeChild([MAPPING_HAPOALIM]);

      const [command, args, options] = mocks.spawn.mock.calls[0] as [
        string,
        string[],
        Record<string, unknown>,
      ];
      expect({ command, args }).toEqual(workerCommand(checkout));
      expect(options).toMatchObject({ cwd: root });
      const spec = JSON.parse(
        itemAt(
          (mocks.spawn.mock.results[0]?.value as FakeChild).stdin.end.mock.calls,
          0
        )[0] as string
      ) as { sessionsDir: string };
      expect(spec.sessionsDir).toBe(path.join(root, 'data', 'sessions'));
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  // DECISIONS #119: the worker's OneZero login reads the OneZero app's client certificate from
  // the file this names; the server never reads it for a sync.
  it("names the OneZero certificate file under the project root in the worker's env", async () => {
    vi.stubEnv('YNAB_SYNC_ONEZERO_CLIENT_PEM', undefined);
    await startJobWithFakeChild([MAPPING_ONEZERO]);

    const options = mocks.spawn.mock.calls[0]?.[2] as { env: Record<string, string | undefined> };
    expect(options.env.YNAB_SYNC_ONEZERO_CLIENT_PEM).toBe(
      path.join(getProjectRoot(), 'config', 'onezero-client.pem')
    );
  });

  it("passes the user's own certificate path on to the worker", async () => {
    vi.stubEnv('YNAB_SYNC_ONEZERO_CLIENT_PEM', '/secure/onezero.pem');
    await startJobWithFakeChild([MAPPING_ONEZERO]);

    const options = mocks.spawn.mock.calls[0]?.[2] as { env: Record<string, string | undefined> };
    expect(options.env.YNAB_SYNC_ONEZERO_CLIENT_PEM).toBe('/secure/onezero.pem');
  });

  it('in demo mode, the OneZero certificate check still runs, and passes on the demo root’s own pair (DECISIONS #119, #129)', async () => {
    const { prepareOneZeroClientCert } =
      await vi.importActual<typeof import('./onezero-client-cert')>('./onezero-client-cert');
    mocks.prepareOneZeroClientCert.mockImplementation(prepareOneZeroClientCert);
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-jobs-demo-pem-'));
    try {
      const root = await createDemoRoot({
        checkoutRoot: process.cwd(),
        ynabBaseUrl: 'http://127.0.0.1:4100',
        parent,
      });
      const pem = path.join(root, 'config', 'onezero-client.pem');
      vi.stubEnv('YNAB_SYNC_DEMO', '1');
      vi.stubEnv('YNAB_SYNC_PROJECT_ROOT', root);
      vi.stubEnv('YNAB_SYNC_ONEZERO_CLIENT_PEM', undefined);

      const { jobId } = await startJobWithFakeChild([MAPPING_ONEZERO]);
      expect(mocks.prepareOneZeroClientCert).toHaveBeenCalledTimes(1);
      expect(mocks.spawn).toHaveBeenCalledTimes(1);
      const options = mocks.spawn.mock.calls[0]?.[2] as { env: Record<string, string | undefined> };
      expect(options.env.YNAB_SYNC_ONEZERO_CLIENT_PEM).toBe(pem);
      finishJob(mocks.spawn.mock.results[0]?.value as FakeChild, ['acct-2']);
      expect(getJob(jobId)?.status).toBe('done');

      // Without the demo's pair the same check stops the OneZero account: demo mode skips nothing.
      fs.rmSync(pem);
      mocks.spawn.mockReset();
      const second = await startJobWithFakeChild([MAPPING_ONEZERO]);
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(getJob(second.jobId)?.accounts[0]?.error?.message).toMatch(/OneZero/);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it('registers secret values, spawns with no ISRAELI_BANKS_VAULT env, and writes credentials to stdin', async () => {
    // Pin the absence of ISRAELI_BANKS_VAULT regardless of the dev shell's own env —
    // `spawn`'s env is built from `{...process.env}`, so if the shell running this
    // test happens to export ISRAELI_BANKS_VAULT (e.g. from the project's own dev
    // setup), the `not.toContain` assertion below would fail spuriously.
    vi.stubEnv('ISRAELI_BANKS_VAULT', undefined);
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [MAPPING_HAPOALIM] });
    mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
    mocks.getBankCredentialsMap.mockReturnValue({
      Hapoalim: { userCode: 'USER_CODE', password: 'PASSWORD' },
    });
    const fakeChild = makeFakeChild();
    mocks.spawn.mockReturnValue(fakeChild);

    await startSyncJob(['acct-1']);

    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    const [, , options] = mocks.spawn.mock.calls[0] as [string, string[], Record<string, unknown>];
    expect(options.env).toBeDefined();
    expect(Object.keys(options.env as object)).not.toContain('ISRAELI_BANKS_VAULT');

    expect(mocks.registerSecretValues).toHaveBeenCalledWith(
      expect.arrayContaining(['YNAB_TOKEN', 'USER_CODE', 'PASSWORD'])
    );

    expect(fakeChild.stdin.end).toHaveBeenCalledTimes(1);
    const written = itemAt(fakeChild.stdin.end.mock.calls, 0)[0] as string;
    const spec = JSON.parse(written) as Record<string, unknown>;
    expect(spec.vault).toBeUndefined();
    expect(spec.credentials).toEqual({
      ynabAccessToken: 'YNAB_TOKEN',
      banks: { Hapoalim: { userCode: 'USER_CODE', password: 'PASSWORD' } },
    });
  });

  it('orders interactive accounts first in the spec and gives hapoalim maxMonths 6', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({
      ok: true,
      mappings: [MAPPING_ONEZERO, MAPPING_HAPOALIM],
    });
    mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
    mocks.getBankCredentialsMap.mockReturnValue({
      Hapoalim: { userCode: 'U', password: 'P' },
      OneZero: { email: 'E', password: 'P2', otpLongTermToken: 'TOKEN', phoneNumber: 'N' },
    });
    markOneZeroTokenFresh('OneZero');
    const fakeChild = makeFakeChild();
    mocks.spawn.mockReturnValue(fakeChild);

    // Request oneZero FIRST — the built spec must still put hapoalim ahead of it.
    await startSyncJob(['acct-2', 'acct-1']);

    const written = itemAt(fakeChild.stdin.end.mock.calls, 0)[0] as string;
    const spec = JSON.parse(written) as {
      accounts: { ynabAccountId: string; provider: string; maxMonths: number }[];
    };
    expect(spec.accounts.map((a) => a.provider)).toEqual(['hapoalim', 'oneZero']);
    expect(spec.accounts[0]).toMatchObject({ ynabAccountId: 'acct-1', maxMonths: 6 });
    expect(spec.accounts[1]).toMatchObject({ ynabAccountId: 'acct-2', maxMonths: 12 });
  });

  // Guards the months→windows alignment: the spec's startDate is "n months back,
  // EXCLUSIVE" (+1 day), so when months === the provider's maxMonths cap the REAL
  // window splitter produces exactly ONE window. The old inclusive start (one day
  // earlier) yielded a trailing one-day sliver window — for Hapoalim that sliver
  // costs a second visible-browser login; for isracard a doubled 429-risky request.
  it('derives a startDate that splits into exactly ONE window for hapoalim at months=6 (cap 6)', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [MAPPING_HAPOALIM] });
    mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
    mocks.getBankCredentialsMap.mockReturnValue({
      Hapoalim: { userCode: 'U', password: 'P' },
    });
    const fakeChild = makeFakeChild();
    mocks.spawn.mockReturnValue(fakeChild);

    await startSyncJob(['acct-1'], { months: 6 });

    const written = itemAt(fakeChild.stdin.end.mock.calls, 0)[0] as string;
    const spec = JSON.parse(written) as { accounts: { startDate: string; maxMonths: number }[] };
    const { startDate, maxMonths } = itemAt(spec.accounts, 0);
    expect(maxMonths).toBe(6);
    expect(splitDateRange(startDate, undefined, maxMonths)).toHaveLength(1);
  });

  it("hands the worker a partly synced account's missing windows and session id", async () => {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [MAPPING_HAPOALIM] });
    mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
    mocks.getBankCredentialsMap.mockReturnValue({
      Hapoalim: { userCode: 'U', password: 'P' },
    });
    const fakeChild = makeFakeChild();
    mocks.spawn.mockReturnValue(fakeChild);
    const windows = [{ start: '2025-10-02', end: '2026-02-01' }];

    await startSyncJob(['acct-1'], {
      windows: { 'acct-1': windows },
      priorSessionIds: { 'acct-1': 'sess-1' },
    });

    const written = itemAt(fakeChild.stdin.end.mock.calls, 0)[0] as string;
    const spec = JSON.parse(written) as { accounts: object[] };
    expect(itemAt(spec.accounts, 0)).toMatchObject({
      startDate: '2025-10-02',
      windows,
      priorSessionId: 'sess-1',
    });
  });

  it('keeps what a retry asks for in the job, through its failure', async () => {
    const windows = [{ start: '2025-10-02', end: '2026-02-01' }];
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM], {
      windows: { 'acct-1': windows },
      priorSessionIds: { 'acct-1': 'sess-1' },
    });
    // A page that re-attaches before the worker says anything can still retry the same dates.
    const asked = { windows, priorSessionId: 'sess-1' };
    expect(getJob(jobId)?.accounts[0]).toMatchObject({ phase: 'queued', retry: asked });

    emitEvents(child, [
      {
        v: 1,
        accountId: 'acct-1',
        type: 'account-error',
        errorType: 'stale',
        message: 'A newer sync session superseded the partial sync.',
      },
      { v: 1, accountId: '', type: 'all-done' },
    ]);
    child.emit('close', 0, null);

    expect(getJob(jobId)?.accounts[0]).toMatchObject({ phase: 'error', retry: asked });
  });

  // The derived start, pinned against the clock and the host's time zone: every row must
  // split into exactly ceil(months / cap) windows (one bank login each) ending today.
  // Every row runs with TZ=Asia/Jerusalem, the time zone real syncs run in. Rows:
  // - 2026-10-30T16:27Z: the instant this test went red in CI on a Dependabot pull request, back
  //   when it read the real clock. The start is 2025-10-31; the old chained split drifted to
  //   04-30 → 10-29 and added a 10-30 sliver, a third visible-browser login. 12-30 too.
  // - 2026-11-14: an ordinary day (always passed).
  // - 2026-11-30 months=6: the clamp edge. A mis-ordered derivation (subtract months, THEN
  //   +1 day) puts the start on 05-31, start + 6 months clamps to 11-30, the window ends
  //   11-29 and a sliver returns.
  // - 2026-01-15T00:30Z months=6: 02:30 in Israel winter, looking back into summer. Date
  //   math in host-local time moved the start an hour across midnight UTC to 2025-07-15,
  //   and a 01-15 sliver followed.
  // - Between Israel midnight and the UTC date change (00:00–02:00 IST, 00:00–03:00 IDT):
  //   "today" is already the next day in Israel, and the last window must end on it, so the
  //   rows posted since midnight come in this run. The start and the clamp both read Israel's
  //   date; a UTC start under an Israel clamp gave a one-day sliver window (DECISIONS #124).
  // See DECISIONS #82.
  it.each([
    ['2026-10-30T16:27:00Z', 12, '2025-10-31', 2, '2026-10-30'],
    ['2026-12-30T12:00:00Z', 12, '2025-12-31', 2, '2026-12-30'],
    ['2026-11-14T12:00:00Z', 12, '2025-11-15', 2, '2026-11-14'],
    ['2026-11-30T12:00:00Z', 6, '2026-06-01', 1, '2026-11-30'],
    ['2026-01-15T00:30:00Z', 6, '2025-07-16', 1, '2026-01-15'],
    ['2026-01-14T23:00:00Z', 6, '2025-07-16', 1, '2026-01-15'], // 01:00 IST
    ['2026-07-14T22:30:00Z', 12, '2025-07-16', 2, '2026-07-15'], // 01:30 IDT
    ['2026-11-29T22:30:00Z', 6, '2026-06-01', 1, '2026-11-30'], // 00:30 IST, the clamp edge
  ])(
    'hapoalim at %s, months=%i: start %s, exactly %i window(s) ending on Israel today %s',
    async (clock, months, expectedStart, expectedWindows, israelToday) => {
      const savedTz = process.env.TZ;
      try {
        process.env.TZ = 'Asia/Jerusalem';
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(clock));
        mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [MAPPING_HAPOALIM] });
        mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
        mocks.getBankCredentialsMap.mockReturnValue({
          Hapoalim: { userCode: 'U', password: 'P' },
        });
        const fakeChild = makeFakeChild();
        mocks.spawn.mockReturnValue(fakeChild);

        await startSyncJob(['acct-1'], { months });

        const written = itemAt(fakeChild.stdin.end.mock.calls, 0)[0] as string;
        const spec = JSON.parse(written) as {
          accounts: { startDate: string; maxMonths: number }[];
        };
        const { startDate, maxMonths } = itemAt(spec.accounts, 0);
        expect(maxMonths).toBe(6);
        expect(startDate).toBe(expectedStart); // (today + 1 day) − months
        const windows = splitDateRange(startDate, undefined, maxMonths);
        expect(windows).toHaveLength(expectedWindows);
        expect(windows.at(-1)?.end).toBe(israelToday);
      } finally {
        vi.useRealTimers();
        if (savedTz === undefined) delete process.env.TZ;
        else process.env.TZ = savedTz;
      }
    }
  );

  it('derives a startDate that splits into exactly ONE window for isracard at months=3 (cap 3)', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [MAPPING_ISRACARD] });
    mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
    mocks.getBankCredentialsMap.mockReturnValue({
      'Isracard-Alex': { id: 'I', card6Digits: '123456', password: 'P' },
    });
    const fakeChild = makeFakeChild();
    mocks.spawn.mockReturnValue(fakeChild);

    await startSyncJob(['acct-3'], { months: 3 });

    const written = itemAt(fakeChild.stdin.end.mock.calls, 0)[0] as string;
    const spec = JSON.parse(written) as { accounts: { startDate: string; maxMonths: number }[] };
    const { startDate, maxMonths } = itemAt(spec.accounts, 0);
    expect(maxMonths).toBe(3);
    expect(splitDateRange(startDate, undefined, maxMonths)).toHaveLength(1);
  });

  it('redacts child stderr chunks before logging them', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [MAPPING_HAPOALIM] });
    mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
    mocks.getBankCredentialsMap.mockReturnValue({
      Hapoalim: { userCode: 'USER_CODE', password: 'PASSWORD' },
    });
    const fakeChild = makeFakeChild();
    mocks.spawn.mockReturnValue(fakeChild);
    mocks.redact.mockImplementation((s: string) =>
      s.includes('PASSWORD') ? '[REDACTED-SENTINEL]' : s
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await startSyncJob(['acct-1']);
    fakeChild.stderr.emit('data', Buffer.from('leaked PASSWORD in stderr\n'));

    expect(mocks.redact).toHaveBeenCalledWith('leaked PASSWORD in stderr');
    expect(errorSpy).toHaveBeenCalledWith('[sync-cli]', '[REDACTED-SENTINEL]');
  });
});

// The observed field failure this guards against: the worker crashed AT IMPORT
// (before emitting a single event), so every account sat in `queued` — and the
// UI, which branches only on per-account `phase`/`error`, rendered an empty,
// error-free result. The exit handler must fold the death into the accounts.
describe('startSyncJob — worker exit while the job is still running', () => {
  it('folds a synthetic error into EVERY account when the child dies before emitting any event', async () => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM, MAPPING_ONEZERO]);

    child.emit('close', 1, null);

    const job = getJob(jobId);
    expect(job?.status).toBe('error');
    expect(job?.accounts).toHaveLength(2);
    for (const account of job?.accounts ?? []) {
      expect(account.phase).toBe('error');
      expect(account.error?.type).toBe('unknown');
      expect(account.error?.message).toContain('code 1');
      expect(account.error?.message).toContain('what it logged is in data/logs/events.jsonl');
    }
  });

  it('keeps a finished account untouched and errors only the unfinished ones on a mid-run death', async () => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM, MAPPING_ONEZERO]);
    emitEvents(child, [
      { v: 1, accountId: 'acct-1', type: 'phase', phase: 'connect' },
      { v: 1, accountId: 'acct-1', type: 'account-done', fetched: 12, matched: 3, sessionId: 's1' },
      { v: 1, accountId: 'acct-2', type: 'phase', phase: 'fetch' },
    ]);

    // Code 0 with an incomplete stream is equally anomalous — still an error.
    child.emit('close', 0, null);

    const job = getJob(jobId);
    expect(job?.status).toBe('error');
    const done = job?.accounts.find((a) => a.accountId === 'acct-1');
    const dead = job?.accounts.find((a) => a.accountId === 'acct-2');
    expect(done).toMatchObject({ phase: 'done', fetched: 12, matched: 3, sessionId: 's1' });
    expect(done?.error).toBeUndefined();
    expect(dead?.phase).toBe('error');
    expect(dead?.error?.message).toContain('code 0');
    expect(dead?.error?.message).toContain('what it logged is in data/logs/events.jsonl');
  });

  it('a worker job-error (a rules file it cannot use) ends the job as a config error; its clean exit changes nothing (DECISIONS #122)', async () => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM, MAPPING_ONEZERO]);
    const message = 'config/provider-rules.json is not valid JSON at line 2, column 3: x. Edit …';

    emitEvents(child, [jobErrorEvent('config', message)]);
    child.emit('close', 0, null);

    const job = getJob(jobId);
    expect(job?.status).toBe('error');
    expect(job?.error).toEqual({ type: 'config', message });
    expect(job?.accounts.map((a) => [a.accountId, a.phase, a.error?.type])).toEqual([
      ['acct-1', 'error', 'config'],
      ['acct-2', 'error', 'config'],
    ]);
    // Never the worker-death text: the job already had its verdict.
    expect(JSON.stringify(job)).not.toContain('exited unexpectedly');
  });

  it('closes superseded sessions when the worker emits a session event', async () => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    emitEvents(child, [
      { v: 1, accountId: 'acct-1', type: 'session', sessionId: 's-new-1' },
      {
        v: 1,
        accountId: 'acct-1',
        type: 'account-done',
        fetched: 2,
        matched: 1,
        sessionId: 's-new-1',
      },
    ]);
    child.emit('close', 0, null);

    expect(mocks.closeSupersededSessionsFor).toHaveBeenCalledTimes(1);
    expect(mocks.closeSupersededSessionsFor).toHaveBeenCalledWith('s-new-1');
    expect(getJob(jobId)?.status).toBe('done');
  });

  it('keeps the job healthy if closing superseded sessions rejects', async () => {
    mocks.closeSupersededSessionsFor.mockRejectedValueOnce(new Error('disk full'));
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    emitEvents(child, [
      { v: 1, accountId: 'acct-1', type: 'session', sessionId: 's-new-2' },
      {
        v: 1,
        accountId: 'acct-1',
        type: 'account-done',
        fetched: 1,
        matched: 0,
        sessionId: 's-new-2',
      },
    ]);
    child.emit('close', 0, null);

    expect(mocks.closeSupersededSessionsFor).toHaveBeenCalledWith('s-new-2');
    await Promise.resolve();
    expect(getJob(jobId)?.status).toBe('done');
  });

  it('a worker that exits non-zero WITHOUT a job-error is still a worker death', async () => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    child.emit('close', 1, null);

    const job = getJob(jobId);
    expect(job?.status).toBe('error');
    expect(job?.error).toBeUndefined();
    expect(job?.accounts[0]?.error?.message).toMatch(/exited unexpectedly \(code 1\)/);
  });

  it('does NOT overwrite a run whose stream completed with all-done', async () => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    emitEvents(child, [
      { v: 1, accountId: 'acct-1', type: 'account-done', fetched: 5 },
      { v: 1, accountId: '', type: 'all-done' },
    ]);

    child.emit('close', 0, null);

    const job = getJob(jobId);
    expect(job?.status).toBe('done');
    expect(job?.accounts[0]).toMatchObject({ phase: 'done', fetched: 5 });
    expect(job?.accounts[0]?.error).toBeUndefined();
  });

  it('names the killing signal when the child dies without an exit code', async () => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    child.emit('close', null, 'SIGKILL');

    const job = getJob(jobId);
    expect(job?.status).toBe('error');
    expect(job?.accounts[0]?.phase).toBe('error');
    expect(job?.accounts[0]?.error?.message).toContain('signal SIGKILL');
  });

  it('folds a per-account error when the spawn itself fails (child "error" event)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM, MAPPING_ONEZERO]);

    child.emit('error', new Error('spawn tsx ENOENT'));

    const job = getJob(jobId);
    expect(job?.status).toBe('error');
    expect(job?.accounts).toHaveLength(2);
    for (const account of job?.accounts ?? []) {
      expect(account.phase).toBe('error');
      expect(account.error?.message).toContain('failed to start');
      expect(account.error?.message).toContain('spawn tsx ENOENT');
    }
  });
});

describe('cancelJob', () => {
  it('returns false for an unknown job id, without ever calling process.kill', () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);

    expect(cancelJob('does-not-exist')).toBe(false);

    expect(killSpy).not.toHaveBeenCalled();
  });

  it('group-kills a registered job (SIGTERM), arms a SIGKILL follow-up, and marks it cancelled', async () => {
    vi.useFakeTimers();
    try {
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
      const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

      const cancelled = cancelJob(jobId);

      expect(cancelled).toBe(true);
      expect(killSpy).toHaveBeenCalledWith(-child.pid, 'SIGTERM');
      expect(getJob(jobId)?.status).toBe('cancelled');

      killSpy.mockClear();
      vi.advanceTimersByTime(5000); // the SIGKILL grace period

      expect(killSpy).toHaveBeenCalledWith(-child.pid, 'SIGKILL');
    } finally {
      vi.useRealTimers();
    }
  });

  it('still returns true when process.kill throws (process group already gone), including on the SIGKILL follow-up', async () => {
    vi.useFakeTimers();
    try {
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw new Error('ESRCH: no such process group');
      });
      const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

      const cancelled = cancelJob(jobId);

      expect(cancelled).toBe(true);
      expect(killSpy).toHaveBeenCalledTimes(1);
      expect(getJob(jobId)?.status).toBe('cancelled');

      // The SIGKILL follow-up timer still fires and still swallows the throw —
      // no unhandled exception escapes the timer callback.
      killSpy.mockClear();
      expect(() => vi.advanceTimersByTime(5000)).not.toThrow();

      expect(killSpy).toHaveBeenCalledWith(-child.pid, 'SIGKILL');
      expect(getJob(jobId)?.status).toBe('cancelled');
    } finally {
      vi.useRealTimers();
    }
  });
});

// DECISIONS #119 + #76: the worker writes its first event before any login, so a token it was
// handed counts as spent even when its OneZero login failed on the local certificate file and
// sent nothing. The server checks the file first, and never takes a token for an account that
// cannot present the certificate.
describe('startSyncJob — the OneZero client certificate file', () => {
  const certMissing = new OneZeroClientCertError(
    'the file is missing',
    '/repo/config/onezero-client.pem'
  );

  function seed(mappings: SyncAccountMapping[], oneZeroToken = 'TOKEN') {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings });
    mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
    mocks.getBankCredentialsMap.mockReturnValue({
      Hapoalim: { userCode: 'U', password: 'P' },
      OneZero: { email: 'E', password: 'P2', otpLongTermToken: oneZeroToken },
    });
  }

  it('an unusable file fails OneZero before its single-use token is taken; the rest still syncs', async () => {
    seed([MAPPING_HAPOALIM, MAPPING_ONEZERO]);
    markOneZeroTokenFresh('OneZero');
    mocks.prepareOneZeroClientCert.mockImplementation(() => {
      throw certMissing;
    });
    const child = makeFakeChild();
    mocks.spawn.mockReturnValue(child);

    const { jobId } = await startSyncJob(['acct-1', 'acct-2']);

    const spec = JSON.parse(itemAt(child.stdin.end.mock.calls, 0)[0] as string) as {
      accounts: { ynabAccountId: string }[];
      credentials: { banks: Record<string, unknown> };
    };
    expect(spec.accounts.map((a) => a.ynabAccountId)).toEqual(['acct-1']);
    expect(Object.keys(spec.credentials.banks)).toEqual(['Hapoalim']);
    const oneZero = getJob(jobId)?.accounts.find((a) => a.accountId === 'acct-2');
    expect(oneZero?.error).toEqual({ type: 'config', message: certMissing.message });

    finishJob(child, ['acct-1']); // the worker wrote to stdout: nothing it held is given back
    expect(getJob(jobId)?.status).toBe('done');
    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('fresh'); // the next sync needs no call
  });

  it('a OneZero-only sync with an unusable file: no spawn, the token untouched', async () => {
    seed([MAPPING_ONEZERO]);
    markOneZeroTokenFresh('OneZero');
    mocks.prepareOneZeroClientCert.mockImplementation(() => {
      throw certMissing;
    });

    const { jobId } = await startSyncJob(['acct-2']);

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(getJob(jobId)?.status).toBe('done');
    expect(getJob(jobId)?.accounts[0]?.error).toEqual({
      type: 'config',
      message: certMissing.message,
    });
    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('fresh');
  });

  it('a usable file: OneZero runs and takes its single-use token as before', async () => {
    seed([MAPPING_ONEZERO]);
    markOneZeroTokenFresh('OneZero');
    const child = makeFakeChild();
    mocks.spawn.mockReturnValue(child);

    await startSyncJob(['acct-2']);

    expect(mocks.prepareOneZeroClientCert).toHaveBeenCalledTimes(1);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('spent');
  });

  // DECISIONS #130: the setup text on /sync also says when the file is open to others.
  it.skipIf(process.platform === 'win32')(
    'an unusable file that is open to other users: the account error says that too',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-jobs-pem-'));
      try {
        const pemPath = path.join(dir, 'onezero-client.pem');
        fs.writeFileSync(pemPath, 'not a certificate');
        fs.chmodSync(pemPath, 0o644);
        const unusable = new OneZeroClientCertError(
          'the file has no private key block (RSA PRIVATE KEY or PRIVATE KEY)',
          pemPath
        );
        seed([MAPPING_ONEZERO]);
        markOneZeroTokenFresh('OneZero');
        mocks.prepareOneZeroClientCert.mockImplementation(() => {
          throw unusable;
        });

        const { jobId } = await startSyncJob(['acct-2']);

        expect(getJob(jobId)?.accounts[0]?.error).toEqual({
          type: 'config',
          message:
            `${unusable.message} The OneZero client certificate file ${pemPath} is open to ` +
            `other users of this computer (mode 0644), and it holds a private key. Run: ` +
            `chmod 600 "${pemPath}"`,
        });
        expect(getJob(jobId)?.accounts[0]?.error?.message).not.toContain('not a certificate');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it('a job without a OneZero account never looks for the file', async () => {
    seed([MAPPING_HAPOALIM]);
    mocks.prepareOneZeroClientCert.mockImplementation(() => {
      throw certMissing;
    });
    mocks.spawn.mockReturnValue(makeFakeChild());

    await startSyncJob(['acct-1']);

    expect(mocks.prepareOneZeroClientCert).not.toHaveBeenCalled();
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });

  it('another failure of the check (no project root) is not mistaken for a missing file', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    seed([MAPPING_ONEZERO]);
    mocks.prepareOneZeroClientCert.mockImplementation(() => {
      throw new Error('Could not find the Israeli Bank Sync for YNAB project root');
    });

    await expect(startSyncJob(['acct-2'])).rejects.toThrow(
      'Could not find the Israeli Bank Sync for YNAB project root'
    );
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});

// A OneZero long-term token now works for ONE login (probe, 2026-10-01). A login with a
// used token is a guaranteed `ErrorInvalidToken`, so it is never attempted: the account
// goes straight to `tokenExpired` ("Refresh token") while the rest of the job syncs.
describe('startSyncJob — OneZero single-use token gate', () => {
  function seed(mappings: SyncAccountMapping[]) {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings });
    mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
    mocks.getBankCredentialsMap.mockReturnValue({
      Hapoalim: { userCode: 'U', password: 'P' },
      OneZero: { email: 'E', password: 'P2', otpLongTermToken: 'TOKEN' },
    });
  }

  it('a used token: OneZero never reaches the worker and asks for a code; the other accounts still sync', async () => {
    seed([MAPPING_HAPOALIM, MAPPING_ONEZERO]);
    const child = makeFakeChild();
    mocks.spawn.mockReturnValue(child);

    const { jobId } = await startSyncJob(['acct-1', 'acct-2']);

    const spec = JSON.parse(itemAt(child.stdin.end.mock.calls, 0)[0] as string) as {
      accounts: { ynabAccountId: string }[];
      credentials: { banks: Record<string, unknown> };
    };
    expect(spec.accounts.map((a) => a.ynabAccountId)).toEqual(['acct-1']);
    expect(Object.keys(spec.credentials.banks)).toEqual(['Hapoalim']); // token never handed out
    const oneZero = getJob(jobId)?.accounts.find((a) => a.accountId === 'acct-2');
    expect(oneZero?.phase).toBe('error');
    expect(oneZero?.error).toEqual({ type: 'tokenExpired', message: ONEZERO_NEEDS_CODE_MESSAGE });
    expect(getJob(jobId)?.status).toBe('running');

    finishJob(child, ['acct-1']);
    expect(getJob(jobId)?.status).toBe('done');
  });

  it('no saved token yet: says so instead of calling it spent, and starts no worker', async () => {
    seed([MAPPING_ONEZERO]);
    mocks.getBankCredentialsMap.mockReturnValue({ OneZero: { email: 'E', password: 'P2' } });

    const { jobId } = await startSyncJob(['acct-2']);

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(getJob(jobId)?.accounts[0]?.error).toEqual({
      type: 'tokenExpired',
      message: ONEZERO_NO_TOKEN_MESSAGE,
    });
  });

  it('a used token on a OneZero-only sync: no spawn at all, a terminal job showing "Refresh token"', async () => {
    seed([MAPPING_ONEZERO]);

    const { jobId } = await startSyncJob(['acct-2']);

    expect(mocks.spawn).not.toHaveBeenCalled();
    const state = getJob(jobId);
    expect(state?.status).toBe('done');
    expect(state?.accounts[0]?.error?.type).toBe('tokenExpired');
  });

  it('a refreshed token syncs once and is spent: the next sync asks for a code again', async () => {
    seed([MAPPING_ONEZERO]);
    markOneZeroTokenFresh('OneZero');
    const child = makeFakeChild();
    mocks.spawn.mockReturnValue(child);

    await startSyncJob(['acct-2']);

    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('spent');
    finishJob(child, ['acct-2']);

    const { jobId } = await startSyncJob(['acct-2']);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(getJob(jobId)?.accounts[0]?.error?.type).toBe('tokenExpired');
  });

  it('two accounts on ONE OneZero item: the first takes the token, the second needs a code', async () => {
    const second: SyncAccountMapping = { ...MAPPING_ONEZERO, ynabAccountId: 'acct-9' };
    seed([MAPPING_ONEZERO, second]);
    markOneZeroTokenFresh('OneZero');
    const child = makeFakeChild();
    mocks.spawn.mockReturnValue(child);

    const { jobId } = await startSyncJob(['acct-2', 'acct-9']);

    const spec = JSON.parse(itemAt(child.stdin.end.mock.calls, 0)[0] as string) as {
      accounts: { ynabAccountId: string }[];
    };
    expect(spec.accounts.map((a) => a.ynabAccountId)).toEqual(['acct-2']);
    expect(getJob(jobId)?.accounts.find((a) => a.accountId === 'acct-9')?.error?.type).toBe(
      'tokenExpired'
    );
  });

  // DECISIONS #94: the verify route now stores the long-lived idToken, which patch hunk 4's
  // login reuses. It is never spent, so no sync asks for a code, from boot on.
  it('a stored idToken syncs twice in a row with no code and no refresh', async () => {
    seed([MAPPING_ONEZERO]);
    const idToken = oneZeroJwt();
    mocks.getBankCredentialsMap.mockReturnValue({
      OneZero: { email: 'E', password: 'P2', otpLongTermToken: idToken },
    });
    for (const run of [1, 2]) {
      const child = makeFakeChild();
      mocks.spawn.mockReturnValue(child);

      const { jobId } = await startSyncJob(['acct-2']);

      expect(mocks.spawn).toHaveBeenCalledTimes(run);
      const spec = JSON.parse(itemAt(child.stdin.end.mock.calls, 0)[0] as string) as {
        credentials: { banks: Record<string, { otpLongTermToken?: string }> };
      };
      expect(spec.credentials.banks['OneZero']?.otpLongTermToken).toBe(idToken);
      finishJob(child, ['acct-2']);
      expect(getJob(jobId)?.accounts[0]?.error).toBeUndefined();
    }
    expect(oneZeroTokenState('OneZero', 'opaque')).toBe('spent'); // nothing was marked or spent
  });

  it('two accounts on ONE OneZero item with an idToken: both run', async () => {
    const second: SyncAccountMapping = { ...MAPPING_ONEZERO, ynabAccountId: 'acct-9' };
    seed([MAPPING_ONEZERO, second]);
    mocks.getBankCredentialsMap.mockReturnValue({
      OneZero: { email: 'E', password: 'P2', otpLongTermToken: oneZeroJwt() },
    });
    const child = makeFakeChild();
    mocks.spawn.mockReturnValue(child);

    await startSyncJob(['acct-2', 'acct-9']);

    const spec = JSON.parse(itemAt(child.stdin.end.mock.calls, 0)[0] as string) as {
      accounts: { ynabAccountId: string }[];
    };
    expect(spec.accounts.map((a) => a.ynabAccountId)).toEqual(['acct-2', 'acct-9']);
  });

  // One window stays the rule: with a legacy single-use token a second window is a doomed
  // second login, and with an idToken it is one more login than needed. OneZero answers any
  // 1–12 month lookback in one window.
  it('OneZero fetches the longest lookback the dropdown offers in a single window', () => {
    expect(maxMonthsForProvider('oneZero')).toBeGreaterThanOrEqual(SYNC_MONTHS_MAX);
  });

  // `src/sync/sync-windows.test.ts` sweeps months 1–12 with its own literal (src/ cannot
  // import web/). Raising SYNC_MONTHS_MAX must raise that sweep's MONTHS_MAX too, or the new
  // lookbacks go unswept.
  it('the window sweep in sync-windows.test.ts covers every lookback the dropdown offers', () => {
    expect(SYNC_MONTHS_MAX).toBeLessThanOrEqual(12);
  });

  it('a credentials failure is reported as such and does not spend a fresh token', async () => {
    seed([MAPPING_ONEZERO]);
    mocks.getBankCredentialsMap.mockReturnValue({}); // OneZero item missing from the bundle
    markOneZeroTokenFresh('OneZero');

    const { jobId } = await startSyncJob(['acct-2']);

    expect(getJob(jobId)?.error?.type).toBe('auth');
    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('fresh');
  });
});

describe('startSyncJob — one job at a time', () => {
  it('rejects a second start while a job is still running, naming the running job id, without touching config or spawn', async () => {
    const { jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    const err = await startSyncJob(['acct-2']).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SyncAlreadyRunningError);
    expect((err as SyncAlreadyRunningError).jobId).toBe(jobId);
    expect((err as SyncAlreadyRunningError).message).toBe('A sync is already running');
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(mocks.loadSyncAccounts).toHaveBeenCalledTimes(1); // the guard runs before any I/O
  });

  it('getRunningJob names the running job and its window, and nothing once it ended', async () => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    expect(getRunningJob()).toMatchObject({ job: { jobId, status: 'running' }, months: 1 });
    finishJob(child, ['acct-1']);
    expect(getRunningJob()).toBeNull();
  });

  it('getRunningJob has the window while the start still waits for an account write', async () => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const write = sharedWriteLock(ACCOUNTS_CONFIG_LOCK)(() => held);
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [] });
    const start = startSyncJob(['acct-1'], { months: 3 });

    const running = getRunningJob();
    release();
    await Promise.all([write, start]);

    expect(running).toMatchObject({ job: { status: 'running' }, months: 3 });
  });

  it('allows a new start once the running job has ended', async () => {
    const { child, jobId: first } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    finishJob(child, ['acct-1']);

    const { jobId: second } = await startJobWithFakeChild([MAPPING_ONEZERO]);

    expect(second).not.toBe(first);
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
  });

  it('a job that failed before spawning (credentials not loaded) never blocks the next start', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [MAPPING_HAPOALIM] });
    mocks.getYnabToken.mockImplementation(() => {
      throw new CredentialsNotLoadedError();
    });
    await startSyncJob(['acct-1']);

    const { jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    expect(getJob(jobId)?.status).toBe('running');
  });

  it('two starts racing through account resolution: the second is refused and only ONE child spawns (no check-then-act window)', async () => {
    let release!: (result: SyncAccountsResult) => void;
    mocks.loadSyncAccounts.mockReturnValue(
      new Promise<SyncAccountsResult>((resolve) => {
        release = resolve;
      })
    );
    mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
    mocks.getBankCredentialsMap.mockReturnValue({ Hapoalim: { userCode: 'U', password: 'P' } });
    mocks.spawn.mockReturnValue(makeFakeChild());

    const first = startSyncJob(['acct-1']);
    const second = startSyncJob(['acct-1']);
    release({ ok: true, mappings: [MAPPING_HAPOALIM] });
    const [a, b] = await Promise.allSettled([first, second]);

    expect(a.status).toBe('fulfilled');
    expect(b.status).toBe('rejected');
    expect((b as PromiseRejectedResult).reason).toBeInstanceOf(SyncAlreadyRunningError);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['missing', 'config/accounts.json is missing. No accounts are set up. Copy …'],
    ['invalid', 'config/accounts.json is not valid JSON at line 3, column 5: x. Edit …'],
  ] as const)(
    'a %s accounts config becomes a terminal job-level config error — pollable, never a 500, no placeholder accounts',
    async (reason, message) => {
      mocks.loadSyncAccounts.mockResolvedValueOnce({ ok: false, reason, message });

      const { jobId } = await startSyncJob(['acct-1', 'acct-2']);

      const state = getJob(jobId);
      expect(state?.status).toBe('error');
      expect(state?.accounts).toEqual([]);
      expect(state?.error).toEqual({ type: 'config', message });
      expect(state?.finishedAt).toBeDefined();
      expect(mocks.spawn).not.toHaveBeenCalled();

      const next = await startJobWithFakeChild([MAPPING_HAPOALIM]); // the failed job does not block the next start
      expect(getJob(next.jobId)?.status).toBe('running');
    }
  );

  it('fabricates no placeholder account anywhere (DECISIONS #122)', () => {
    const source = fs.readFileSync(path.join(__dirname, 'sync-jobs.ts'), 'utf8');
    expect(source).not.toMatch(/provider:\s*'unknown'/);
  });

  it('a loader that THROWS releases the reservation and rethrows — the next start is not blocked', async () => {
    mocks.loadSyncAccounts.mockRejectedValueOnce(new Error('disk on fire'));
    await expect(startSyncJob(['acct-1'])).rejects.toThrow('disk on fire');

    const { jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    expect(getJob(jobId)?.status).toBe('running');
  });
});

describe('cancelJob — terminal jobs and the reducer fold', () => {
  it('is a no-op on a finished job: returns false, never signals the (possibly recycled) pid, arms no SIGKILL timer', async () => {
    vi.useFakeTimers();
    try {
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
      const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
      finishJob(child, ['acct-1']);
      expect(getJob(jobId)?.status).toBe('done');

      expect(cancelJob(jobId)).toBe(false);

      vi.advanceTimersByTime(5000);
      expect(killSpy).not.toHaveBeenCalled();
      expect(getJob(jobId)?.status).toBe('done');
    } finally {
      vi.useRealTimers();
    }
  });

  it('folds cancellation through every unfinished account (the reducer), leaving a finished one untouched', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(process, 'kill').mockImplementation(() => true);
      const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM, MAPPING_ONEZERO]);
      emitEvents(child, [
        {
          v: 1,
          accountId: 'acct-1',
          type: 'account-done',
          fetched: 2,
          matched: 2,
          neu: 0,
          pending: 0,
        },
      ]);

      expect(cancelJob(jobId)).toBe(true);

      const state = getJob(jobId);
      expect(state?.status).toBe('cancelled');
      expect(state?.accounts[0]).toMatchObject({ accountId: 'acct-1', phase: 'done' });
      expect(state?.accounts[1]).toMatchObject({
        accountId: 'acct-2',
        phase: 'error',
        error: { type: 'unknown', message: 'Cancelled before this account finished' },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('job registry TTL', () => {
  it('prunes a job that has been terminal for JOB_TTL_MS on the next start, and keeps a younger one', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-09-03T10:00:00.000Z'));
      const a = await startJobWithFakeChild([MAPPING_HAPOALIM]);
      finishJob(a.child, ['acct-1']);

      vi.advanceTimersByTime(JOB_TTL_MS - 60_000);
      const b = await startJobWithFakeChild([MAPPING_ONEZERO]);
      expect(getJob(a.jobId)).not.toBeNull(); // 9 min: still there
      finishJob(b.child, ['acct-2']);

      vi.advanceTimersByTime(60_000); // a: 10 min terminal, b: 1 min
      await startJobWithFakeChild([MAPPING_HAPOALIM]);

      expect(getJob(a.jobId)).toBeNull();
      expect(getJob(b.jobId)).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never prunes a running job, however old', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-09-03T10:00:00.000Z'));
      const { jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
      vi.advanceTimersByTime(3 * JOB_TTL_MS);

      const err = await startSyncJob(['acct-2']).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(SyncAlreadyRunningError); // still registered, still running
      expect(getJob(jobId)?.status).toBe('running');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [
      'cancelled',
      (child: FakeChild, jobId: string) => {
        cancelJob(jobId);
        child.emit('close', null, 'SIGTERM');
      },
    ],
    [
      'error (the worker died mid-run)',
      (child: FakeChild, _jobId: string) => {
        child.emit('close', 1, null);
      },
    ],
  ])(
    'prunes a job that ended as %s after JOB_TTL_MS — every terminal status starts the TTL clock, not only done',
    async (_label, end) => {
      vi.useFakeTimers();
      try {
        vi.spyOn(process, 'kill').mockImplementation(() => true);
        vi.setSystemTime(new Date('2026-09-03T10:00:00.000Z'));
        const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
        end(child, jobId);
        expect(getJob(jobId)?.status).not.toBe('running');

        vi.advanceTimersByTime(JOB_TTL_MS);
        await startJobWithFakeChild([MAPPING_ONEZERO]);

        expect(getJob(jobId)).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    }
  );
});

describe('killRunningJobs / the exit hook', () => {
  it('SIGTERMs only the process groups of RUNNING jobs', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const a = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 4242 });
    finishJob(a.child, ['acct-1']);
    await startJobWithFakeChild([MAPPING_ONEZERO], { pid: 4243 });

    killRunningJobs();

    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(killSpy).toHaveBeenCalledWith(-4243, 'SIGTERM');
  });

  it('registers the process exit hook exactly once across starts', async () => {
    const onSpy = vi.spyOn(process, 'on');
    const a = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    finishJob(a.child, ['acct-1']);
    await startJobWithFakeChild([MAPPING_ONEZERO]);

    const exitHooks = onSpy.mock.calls.filter(([event]) => event === 'exit');
    expect(exitHooks).toHaveLength(1);
    expect(exitHooks[0]?.[1]).toBe(killRunningJobs);
  });
});

describe('child stdin', () => {
  it('survives an EPIPE on the child stdin (the child died before reading its JobSpec): logs a redacted line, does not throw', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });

    expect(() => child.stdin.emit('error', epipe)).not.toThrow();

    expect(mocks.redact).toHaveBeenCalledWith('write EPIPE');
    expect(errorSpy).toHaveBeenCalledWith('[sync-cli stdin]', 'write EPIPE');
  });
});

describe('startSyncJob — env knobs are read at call time and validated', () => {
  const startDateOf = (child: FakeChild): string =>
    itemAt(
      (
        JSON.parse(itemAt(child.stdin.end.mock.calls, 0)[0] as string) as {
          accounts: { startDate: string }[];
        }
      ).accounts,
      0
    ).startDate;

  it('SYNC_STAGGER_MS is read when the job starts, not when the module loaded', async () => {
    vi.stubEnv('SYNC_STAGGER_MS', '1000');

    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    const spec = JSON.parse(itemAt(child.stdin.end.mock.calls, 0)[0] as string) as {
      staggerMs: unknown;
    };
    expect(spec.staggerMs).toBe(1000);
  });

  it('a non-numeric SYNC_STAGGER_MS falls back to 45000 in the written JobSpec (a NaN used to serialise as null)', async () => {
    vi.stubEnv('SYNC_STAGGER_MS', 'abc');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    const spec = JSON.parse(itemAt(child.stdin.end.mock.calls, 0)[0] as string) as {
      staggerMs: unknown;
    };
    expect(spec.staggerMs).toBe(45000);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('SYNC_STAGGER_MS="abc"'));
  });

  it('a SYNC_STAGGER_MS above MAX_STAGGER_MS falls back to 45000 with a warning', async () => {
    vi.stubEnv('SYNC_STAGGER_MS', String(MAX_STAGGER_MS + 1));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    const spec = JSON.parse(itemAt(child.stdin.end.mock.calls, 0)[0] as string) as {
      staggerMs: unknown;
    };
    expect(spec.staggerMs).toBe(45000);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('SYNC_STAGGER_MS="600001"'));
  });

  it('a non-numeric SYNC_DEFAULT_MONTHS falls back to 1 month — the same startDate as an explicit months: 1', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.stubEnv('SYNC_DEFAULT_MONTHS', 'abc');
    const viaEnv = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    __resetJobsForTests();
    vi.unstubAllEnvs();
    const explicit = await startJobWithFakeChild([MAPPING_HAPOALIM], { months: 1 });

    expect(startDateOf(viaEnv.child)).toBe(startDateOf(explicit.child));
  });

  it.each(['0', '13'])(
    'SYNC_DEFAULT_MONTHS=%s (outside 1–12) falls back to 1 month with a warning — the dropdown range applies to the env default too',
    async (raw) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      vi.stubEnv('SYNC_DEFAULT_MONTHS', raw);
      const viaEnv = await startJobWithFakeChild([MAPPING_HAPOALIM]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`SYNC_DEFAULT_MONTHS="${raw}"`));
      __resetJobsForTests();
      vi.unstubAllEnvs();
      const explicit = await startJobWithFakeChild([MAPPING_HAPOALIM], { months: 1 });

      expect(startDateOf(viaEnv.child)).toBe(startDateOf(explicit.child));
    }
  );
});

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A fake child whose spawn FAILED: Node gives it no pid (`spawn` of a missing binary). */
function makePidlessChild(): FakeChild {
  const child = makeFakeChild();
  Reflect.set(child, 'pid', undefined);
  return child;
}

function seedHapoalim(): void {
  mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [MAPPING_HAPOALIM] });
  mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
  mocks.getBankCredentialsMap.mockReturnValue({ Hapoalim: { userCode: 'U', password: 'P' } });
}

function seedHapoalimAndOneZero(): void {
  mocks.loadSyncAccounts.mockResolvedValue({
    ok: true,
    mappings: [MAPPING_HAPOALIM, MAPPING_ONEZERO],
  });
  mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
  mocks.getBankCredentialsMap.mockReturnValue({
    Hapoalim: { userCode: 'U', password: 'P' },
    OneZero: { email: 'E', password: 'P2', otpLongTermToken: 'TOKEN' },
  });
}

/**
 * Every `spawn` yields a fake child with its own pid and a LIVE counter: +1 at spawn, -1 on its
 * 'close'. `maxLive()` is the invariant these tests pin: never more than one live worker.
 */
function trackSpawns() {
  let live = 0;
  let max = 0;
  let nextPid = 2000;
  const children: FakeChild[] = [];
  mocks.spawn.mockImplementation(() => {
    const child = makeFakeChild(nextPid++);
    children.push(child);
    live += 1;
    max = Math.max(max, live);
    child.once('close', () => {
      live -= 1;
    });
    return child;
  });
  return { children, maxLive: () => max, live: () => live };
}

/** The job id of the start currently holding the slot, learned the way a 409-attached client learns it. */
async function runningJobId(): Promise<string> {
  const err = await startSyncJob(['acct-1']).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(SyncAlreadyRunningError);
  return (err as SyncAlreadyRunningError).jobId;
}

// REAL timers throughout: a lifecycle bug is an event-loop bug, which fake timers cannot see.
describe('startSyncJob — a previous worker that is still shutting down', () => {
  it('Cancel then Sync: the second worker is spawned only after the first child has closed', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    __setLifecycleTimingsForTests({ previousWorkerWaitMs: 3000 });
    seedHapoalim();
    const tracker = trackSpawns();
    const first = await startSyncJob(['acct-1']);
    cancelJob(first.jobId);
    expect(getJob(first.jobId)?.status).toBe('cancelled');

    const second = startSyncJob(['acct-1']);
    await realSleep(150);

    expect(mocks.spawn).toHaveBeenCalledTimes(1); // the first child is still alive
    // The waiting start holds the slot: a third start is the ordinary 409 attach.
    await expect(startSyncJob(['acct-1'])).rejects.toBeInstanceOf(SyncAlreadyRunningError);

    tracker.children[0]?.emit('close', null, 'SIGTERM');
    const { jobId } = await second;

    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(getJob(jobId)?.status).toBe('running');
    expect(tracker.maxLive()).toBe(1);
  });

  // A OneZero-only job spawns without any fresh mark when the stored token is an idToken
  // (DECISIONS #94), so the wait must know that too, or it would skip straight to the spawn.
  it('Cancel then Sync on a OneZero-only job with an idToken: still one live worker at a time', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    __setLifecycleTimingsForTests({ previousWorkerWaitMs: 3000 });
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [MAPPING_ONEZERO] });
    mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
    mocks.getBankCredentialsMap.mockReturnValue({
      OneZero: { email: 'E', password: 'P2', otpLongTermToken: oneZeroJwt() },
    });
    const tracker = trackSpawns();
    const first = await startSyncJob(['acct-2']);
    cancelJob(first.jobId);

    const second = startSyncJob(['acct-2']);
    await realSleep(150);
    expect(mocks.spawn).toHaveBeenCalledTimes(1); // waiting for the first child

    tracker.children[0]?.emit('close', null, 'SIGTERM');
    await second;
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(tracker.maxLive()).toBe(1);
  });

  it('a first child that never closes: no second spawn, a terminal "still shutting down" error within the bound', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    __setLifecycleTimingsForTests({ previousWorkerWaitMs: 200 });
    seedHapoalim();
    const tracker = trackSpawns();
    const first = await startSyncJob(['acct-1']);
    cancelJob(first.jobId);

    const began = performance.now();
    const { jobId } = await startSyncJob(['acct-1']);
    const waited = performance.now() - began;

    expect(waited).toBeGreaterThanOrEqual(150);
    expect(waited).toBeLessThan(1500);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    const state = getJob(jobId);
    expect(state?.status).toBe('error');
    expect(state?.accounts[0]?.phase).toBe('error');
    expect(state?.accounts[0]?.error?.message).toMatch(/still shutting down/i);
    expect(state?.accounts[0]?.error?.message).toMatch(/try again/i);

    // The error job does not hold the slot, and once the old child is gone a start spawns.
    tracker.children[0]?.emit('close', null, 'SIGKILL');
    const third = await startSyncJob(['acct-1']);
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(getJob(third.jobId)?.status).toBe('running');
    expect(tracker.maxLive()).toBe(1);
  });

  it('a child whose spawn failed (no pid; Node emits "error" then "close") is not waited for', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    __setLifecycleTimingsForTests({ previousWorkerWaitMs: 3000 });
    seedHapoalim();
    const broken = makePidlessChild();
    mocks.spawn.mockReturnValue(broken);
    await startSyncJob(['acct-1']);
    broken.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
    broken.emit('close', -2, null);
    mocks.spawn.mockReturnValue(makeFakeChild(1002));

    const began = performance.now();
    await startSyncJob(['acct-1']);

    expect(performance.now() - began).toBeLessThan(1000);
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
  });

  it('a spawn failure that emits only "error" (never "close") is also treated as closed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    __setLifecycleTimingsForTests({ previousWorkerWaitMs: 3000 });
    seedHapoalim();
    const broken = makePidlessChild();
    mocks.spawn.mockReturnValue(broken);
    await startSyncJob(['acct-1']);
    broken.emit('error', new Error('spawn ENOENT')); // no 'close' follows in this fake
    mocks.spawn.mockReturnValue(makeFakeChild(1002));

    const began = performance.now();
    await startSyncJob(['acct-1']);

    expect(performance.now() - began).toBeLessThan(1000);
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
  });

  // F1: B's slot is reserved with no child while it waits for A's child. Cancelling B has no pid
  // to kill, so it used to set nothing — and B went on to take the OneZero tokens and spawn.
  it('F1: cancelling a start that is still waiting stops it from spawning, and spends no OneZero token', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    __setLifecycleTimingsForTests({ previousWorkerWaitMs: 3000 });
    seedHapoalimAndOneZero();
    markOneZeroTokenFresh('OneZero');
    const tracker = trackSpawns();
    const a = await startSyncJob(['acct-1', 'acct-2']);
    cancelJob(a.jobId); // A's child is alive, shutting down
    markOneZeroTokenFresh('OneZero'); // a fresh token for B's start

    const pendingB = startSyncJob(['acct-1', 'acct-2']);
    await realSleep(50);
    const bId = await runningJobId();
    expect(cancelJob(bId)).toBe(true);
    expect(getJob(bId)?.status).toBe('cancelled');

    tracker.children[0]?.emit('close', null, 'SIGTERM');
    const resolved = await pendingB;
    await realSleep(100);

    expect(resolved.jobId).toBe(bId);
    expect(getJob(bId)?.status).toBe('cancelled'); // never revived
    expect(mocks.spawn).toHaveBeenCalledTimes(1); // B never spawned
    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('fresh'); // and never took the token
    expect(tracker.maxLive()).toBe(1);
  });

  // F2: A cancelled and alive; B waits; B is cancelled; C starts. C must see B (still resolving)
  // and wait for it, or both continuations spawn when A closes.
  it('F2: A cancelled+alive, B starts and is cancelled while waiting, C starts, A closes — at most one live worker', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    __setLifecycleTimingsForTests({ previousWorkerWaitMs: 3000 });
    seedHapoalim();
    const tracker = trackSpawns();
    const a = await startSyncJob(['acct-1']);
    cancelJob(a.jobId);

    const pendingB = startSyncJob(['acct-1']);
    await realSleep(50);
    const bId = await runningJobId();
    cancelJob(bId);
    const pendingC = startSyncJob(['acct-1']);
    await realSleep(100);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);

    tracker.children[0]?.emit('close', null, 'SIGTERM'); // A closes
    const [b, c] = await Promise.all([pendingB, pendingC]);
    await realSleep(50);

    expect(b.jobId).toBe(bId);
    expect(getJob(bId)?.status).toBe('cancelled');
    expect(getJob(c.jobId)?.status).toBe('running');
    expect(mocks.spawn.mock.calls.length).toBeLessThanOrEqual(2);
    expect(tracker.maxLive()).toBe(1);
  });

  // F3: a job finished by its events whose child never closes.
  it('F3: a terminal job with a live child is never pruned, however old', async () => {
    seedHapoalim();
    const tracker = trackSpawns();
    const a = await startSyncJob(['acct-1']);
    emitEvents(itemAt(tracker.children, 0), [{ v: 1, accountId: '', type: 'all-done' }]);
    expect(getJob(a.jobId)?.status).not.toBe('running');

    pruneJobs(Date.now() + 3 * JOB_TTL_MS);

    expect(getJob(a.jobId)).not.toBeNull();
  });

  it("a finished job's leftover child never blocks a new sync: the next start group-kills it and spawns once it closes", async () => {
    const killed: number[] = [];
    const tracker = trackSpawns();
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 'SIGTERM') {
        killed.push(pid);
        const child = tracker.children.find((c) => -c.pid === pid);
        setTimeout(() => child?.emit('close', null, 'SIGTERM'), 30);
      }
      return true;
    });
    __setLifecycleTimingsForTests({ previousWorkerWaitMs: 1500 });
    seedHapoalim();
    const a = await startSyncJob(['acct-1']);
    emitEvents(itemAt(tracker.children, 0), [{ v: 1, accountId: '', type: 'all-done' }]);
    expect(getJob(a.jobId)?.status).toBe('done'); // finished by events; its child has not closed

    const b = await startSyncJob(['acct-1']);

    expect(killed).toEqual([-2000]);
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(getJob(b.jobId)?.status).toBe('running');
    expect(tracker.maxLive()).toBe(1);
  });

  it('the exit hook signals every live child, whatever its job status', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    seedHapoalim();
    const tracker = trackSpawns();
    await startSyncJob(['acct-1']);
    emitEvents(itemAt(tracker.children, 0), [{ v: 1, accountId: '', type: 'all-done' }]);

    killRunningJobs();

    expect(killSpy).toHaveBeenCalledWith(-2000, 'SIGTERM');
  });

  it('linger kill: a job finished by events whose child does not exit is group-killed after the linger', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    __setLifecycleTimingsForTests({ lingerMs: 120 });
    seedHapoalim();
    const tracker = trackSpawns();
    await startSyncJob(['acct-1']);
    emitEvents(itemAt(tracker.children, 0), [{ v: 1, accountId: '', type: 'all-done' }]);
    expect(killSpy).not.toHaveBeenCalled();

    await realSleep(350);

    expect(killSpy).toHaveBeenCalledWith(-2000, 'SIGTERM');
  });

  it('linger kill is cleared on close: a child that exits in time is never signalled', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    __setLifecycleTimingsForTests({ lingerMs: 120 });
    seedHapoalim();
    const tracker = trackSpawns();
    await startSyncJob(['acct-1']);
    emitEvents(itemAt(tracker.children, 0), [{ v: 1, accountId: '', type: 'all-done' }]);
    tracker.children[0]?.emit('close', 0, null);

    await realSleep(350);

    expect(killSpy).not.toHaveBeenCalled();
  });
});

describe('startSyncJob — a worker that goes silent', () => {
  it('by default, stops a stuck worker after 40 minutes of silence, not before', async () => {
    vi.useFakeTimers();
    try {
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
      const { jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 769 });

      await vi.advanceTimersByTimeAsync(40 * 60_000 - 1);
      expect(getJob(jobId)?.status).toBe('running');

      await vi.advanceTimersByTimeAsync(1);
      expect(killSpy).toHaveBeenCalledWith(-769, 'SIGTERM');
      expect(getJob(jobId)?.status).toBe('error');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a worker silent from birth (the initial arm) is killed after the bound', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    __setLifecycleTimingsForTests({ workerSilenceLimitMs: 200 });
    const { jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 770 });

    await realSleep(500);

    expect(killSpy).toHaveBeenCalledWith(-770, 'SIGTERM');
    expect(getJob(jobId)?.status).toBe('error');
  });

  it('stops a worker that makes no progress: group kill, terminal error, in-flight account failed', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    __setLifecycleTimingsForTests({ workerSilenceLimitMs: 200 });
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 777 });
    emitEvents(child, [{ v: 1, accountId: 'acct-1', type: 'phase', phase: 'fetch' }]);

    await realSleep(500);

    expect(killSpy).toHaveBeenCalledWith(-777, 'SIGTERM');
    const state = getJob(jobId);
    expect(state?.status).toBe('error'); // not 'cancelled'
    expect(state?.accounts[0]?.phase).toBe('error');
    expect(state?.accounts[0]?.error?.message).toMatch(/no progress/i);
    expect(state?.accounts[0]?.error?.message).toMatch(/stopped/i);

    // The dying child's late 'close' must not rewrite the verdict.
    child.emit('close', null, 'SIGTERM');
    expect(getJob(jobId)?.status).toBe('error');
  });

  it('a worker that keeps writing STDOUT event lines is never killed', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    __setLifecycleTimingsForTests({ workerSilenceLimitMs: 250 });
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 778 });

    for (let i = 0; i < 8; i++) {
      await realSleep(80);
      emitEvents(child, [{ v: 1, accountId: 'acct-1', type: 'counts', fetched: i }]);
    }

    expect(killSpy).not.toHaveBeenCalled();
    expect(getJob(jobId)?.status).toBe('running');
    finishJob(child, ['acct-1']);
  });

  it('a worker that writes only STDERR (Chromium noise) is still killed after the bound', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    __setLifecycleTimingsForTests({ workerSilenceLimitMs: 250 });
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 780 });

    for (let i = 0; i < 8; i++) {
      await realSleep(80);
      child.stderr.emit('data', Buffer.from('chromium noise'));
    }

    expect(killSpy).toHaveBeenCalledWith(-780, 'SIGTERM');
    expect(getJob(jobId)?.status).toBe('error');
  });

  it("clears the watchdog on close: no late kill is ever aimed at a finished job's pid", async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    __setLifecycleTimingsForTests({ workerSilenceLimitMs: 150 });
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 779 });
    finishJob(child, ['acct-1']);
    expect(getJob(jobId)?.status).toBe('done');

    await realSleep(450);

    expect(killSpy).not.toHaveBeenCalled();
  });
});

describe('startSyncJob — the stdout line buffer is bounded', () => {
  const secret = 'SECRETSECRET';
  const big = (): Buffer =>
    Buffer.from(secret.repeat(Math.ceil((1.2 * 1024 * 1024) / secret.length)));
  const oversizedLogs = (calls: unknown[][]): unknown[][] =>
    calls.filter((call) => /oversized/i.test(String(call[0])));

  it('(i) more than the cap with NO newline: the drop is logged at once, before any newline arrives', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    child.stdout.emit('data', big()); // no newline anywhere

    expect(oversizedLogs(errorSpy.mock.calls)).toHaveLength(1);
  });

  it('(i) the rest of an endless line is skipped, logged once per job, content never logged, and reading resumes', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    child.stdout.emit('data', big());
    child.stdout.emit('data', big());
    child.stdout.emit('data', Buffer.from(`${secret}\n`)); // the oversized line finally ends
    emitEvents(child, [{ v: 1, accountId: 'acct-1', type: 'phase', phase: 'fetch' }]);

    expect(getJob(jobId)?.accounts[0]?.phase).toBe('fetch'); // still reading afterwards
    expect(oversizedLogs(errorSpy.mock.calls)).toHaveLength(1);
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(secret);
  });

  it('(ii) ONE chunk with a complete over-cap line, a newline and a valid event: the line is dropped (logged) and the event folds', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    const event = JSON.stringify({ v: 1, accountId: 'acct-1', type: 'phase', phase: 'fetch' });

    child.stdout.emit('data', Buffer.concat([big(), Buffer.from('\n'), Buffer.from(`${event}\n`)]));

    expect(oversizedLogs(errorSpy.mock.calls)).toHaveLength(1);
    expect(errorSpy.mock.calls.some((c) => c[0] === '[sync-cli malformed line]')).toBe(false);
    expect(getJob(jobId)?.accounts[0]?.phase).toBe('fetch');
  });
});

describe('startSyncJob — stdout is decoded across chunk boundaries', () => {
  it('a Hebrew event line split in the middle of a multi-byte character folds to the exact original text', async () => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    const message = 'שגיאה בחשבון הבנק';
    const wire = Buffer.from(
      `${JSON.stringify({ v: 1, accountId: 'acct-1', type: 'account-error', errorType: 'unknown', message })}\n`
    );
    const firstLetter = wire.indexOf(Buffer.from('ש'));
    expect(firstLetter).toBeGreaterThan(0);

    child.stdout.emit('data', wire.subarray(0, firstLetter + 1)); // one byte of a two-byte letter
    child.stdout.emit('data', wire.subarray(firstLetter + 1));

    expect(getJob(jobId)?.accounts[0]?.error?.message).toBe(message);
  });
});

describe('startSyncJob — a bank pause is stamped when the server reads it (DECISIONS #105)', () => {
  it('a waiting line ends its pause waitMs after it arrived, and a later line never moves it', async () => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM, MAPPING_ONEZERO]);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-15T20:00:00.000Z'));
      emitEvents(child, [{ v: 1, accountId: 'acct-2', type: 'waiting', waitMs: 45_000 }]);
      const until = Date.parse('2026-11-15T20:00:45.000Z');
      expect(getJob(jobId)?.accounts[1]).toMatchObject({ phase: 'waiting', waitUntil: until });

      vi.setSystemTime(new Date('2026-11-15T20:00:10.000Z'));
      emitEvents(child, [{ v: 1, accountId: 'acct-1', type: 'phase', phase: 'fetch' }]);
      expect(getJob(jobId)?.accounts[1]?.waitUntil).toBe(until);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('startSyncJob — event-fold failures are logged, not swallowed', () => {
  it('a line that is not JSON: its length alone is logged, under its own prefix; the job keeps running', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.redact.mockImplementation((s: string) => s.replace(/TOKEN\w*/g, '[x]'));
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    child.stdout.emit('data', Buffer.from(`not json TOKEN123 ${'y'.repeat(2000)}\n`));
    emitEvents(child, [{ v: 1, accountId: 'acct-1', type: 'phase', phase: 'fetch' }]);

    const calls = errorSpy.mock.calls.filter((c) => c[0] === '[sync-cli malformed line]');
    expect(calls).toHaveLength(1);
    // Its length only: a library that prints on stdout could print a row.
    expect(String(calls[0]?.[1])).toContain('2018 characters');
    expect(JSON.stringify(calls)).not.toMatch(/not json|TOKEN|yyy/);
    expect(getJob(jobId)?.status).toBe('running');
    expect(getJob(jobId)?.accounts[0]?.phase).toBe('fetch');
  });

  it('a reducer exception is logged (redacted message) under a different prefix; the job keeps running', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    child.stdout.emit('data', Buffer.from('null\n')); // valid JSON the reducer cannot fold
    emitEvents(child, [{ v: 1, accountId: 'acct-1', type: 'phase', phase: 'fetch' }]);

    const calls = errorSpy.mock.calls.filter((c) => c[0] === '[sync-cli event error]');
    expect(calls).toHaveLength(1);
    expect(errorSpy.mock.calls.some((c) => c[0] === '[sync-cli malformed line]')).toBe(false);
    expect(getJob(jobId)?.accounts[0]?.phase).toBe('fetch');
  });

  it('a worker spewing garbage cannot flood the terminal: each kind is capped per job', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    child.stdout.emit('data', Buffer.from('garbage\n'.repeat(500)));
    child.stdout.emit('data', Buffer.from('null\n'.repeat(500)));

    const logged = errorSpy.mock.calls.filter((c) => String(c[0]).startsWith('[sync-cli '));
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.length).toBeLessThanOrEqual(10);
  });

  it('five malformed lines cannot hide the reducer exception that follows: the budgets are separate', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    child.stdout.emit('data', Buffer.from('garbage\n'.repeat(5)));
    child.stdout.emit('data', Buffer.from('null\n'));

    expect(errorSpy.mock.calls.filter((c) => c[0] === '[sync-cli malformed line]')).toHaveLength(5);
    expect(errorSpy.mock.calls.filter((c) => c[0] === '[sync-cli event error]')).toHaveLength(1);
  });
});

describe('startSyncJob — a failed spawn gives the OneZero token back', () => {
  function seedOneZero(): void {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [MAPPING_ONEZERO] });
    mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
    mocks.getBankCredentialsMap.mockReturnValue({
      OneZero: { email: 'E', password: 'P2', otpLongTermToken: 'TOKEN' },
    });
    markOneZeroTokenFresh('OneZero');
  }

  it('the child never got a pid: the token is fresh again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    seedOneZero();
    const broken = makePidlessChild();
    mocks.spawn.mockReturnValue(broken);
    await startSyncJob(['acct-2']);
    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('spent'); // spent for the spawn

    broken.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));

    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('fresh');
  });

  it('spawn() itself throwing gives the token back and releases the slot', async () => {
    seedOneZero();
    mocks.spawn.mockImplementation(() => {
      throw new Error('spawn exploded');
    });

    await expect(startSyncJob(['acct-2'])).rejects.toThrow('spawn exploded');

    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('fresh');
    mocks.spawn.mockReset();
    mocks.spawn.mockReturnValue(makeFakeChild());
    await expect(startSyncJob(['acct-2'])).resolves.toBeDefined(); // the slot is free again
  });

  it('anything throwing between taking the token and a successful spawn gives it back', async () => {
    seedOneZero();
    mocks.registerSecretValues.mockImplementation(() => {
      throw new Error('registry exploded');
    });

    await expect(startSyncJob(['acct-2'])).rejects.toThrow('registry exploded');

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('fresh');
  });

  it('the worker DID start (has a pid): an "error" event afterwards never restores the token', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    seedOneZero();
    const child = makeFakeChild(4242);
    mocks.spawn.mockReturnValue(child);
    await startSyncJob(['acct-2']);

    child.emit('error', new Error('kill EPERM'));

    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('spent');
  });

  it('a worker that spoke (any stdout) and then exited never restores the token', async () => {
    seedOneZero();
    const child = makeFakeChild(4242);
    mocks.spawn.mockReturnValue(child);
    await startSyncJob(['acct-2']);
    emitEvents(child, [{ v: 1, accountId: 'acct-2', type: 'phase', phase: 'connect' }]);

    child.emit('close', 1, null);

    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('spent');
  });

  it('a worker that never wrote to stdout and closed (died at import) gives the token back', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    seedOneZero();
    const child = makeFakeChild(4242);
    mocks.spawn.mockReturnValue(child);
    await startSyncJob(['acct-2']);
    child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));

    child.emit('close', 1, null);

    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('fresh');
  });

  // DECISIONS #122 amends #76: the worker's only line before any login can be a `job-error`
  // (a rules file it cannot use). Such a worker never reached OneZero, so its token is good.
  const RULES_BROKEN = jobErrorEvent('config', 'config/provider-rules.json is not valid JSON …');

  it('a worker whose ONLY stdout was a job-error line gives the token back', async () => {
    seedOneZero();
    const child = makeFakeChild(4242);
    mocks.spawn.mockReturnValue(child);
    const { jobId } = await startSyncJob(['acct-2']);
    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('spent'); // spent for the spawn

    emitEvents(child, [RULES_BROKEN]);
    child.emit('close', 0, null);

    expect(getJob(jobId)?.error?.type).toBe('config');
    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('fresh');
  });

  it('the job-error line split across two chunks still counts as the only line', async () => {
    seedOneZero();
    const child = makeFakeChild(4242);
    mocks.spawn.mockReturnValue(child);
    await startSyncJob(['acct-2']);
    const line = JSON.stringify(RULES_BROKEN) + '\n';

    child.stdout.emit('data', Buffer.from(line.slice(0, 20)));
    child.stdout.emit('data', Buffer.from(line.slice(20)));
    child.emit('close', 0, null);

    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('fresh');
  });

  it.each<[string, (child: FakeChild) => void]>([
    [
      'another event',
      (child) =>
        emitEvents(child, [{ v: 1, accountId: 'acct-2', type: 'phase', phase: 'connect' }]),
    ],
    ['a child report', (child) => emitEvents(child, [spawned(5151)])],
    ['an unparseable line', (child) => child.stdout.emit('data', Buffer.from('not json\n'))],
    ['a blank line', (child) => child.stdout.emit('data', Buffer.from('   \n'))],
    [
      'an oversized line',
      (child) => child.stdout.emit('data', Buffer.from('x'.repeat(STDOUT_LINE_CAP_CHARS + 1))),
    ],
    ['an unterminated tail', (child) => child.stdout.emit('data', Buffer.from('{"v":1'))],
  ])('a job-error plus %s: the token is NOT given back (fail closed)', async (_label, other) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    seedOneZero();
    const child = makeFakeChild(4242);
    mocks.spawn.mockReturnValue(child);
    await startSyncJob(['acct-2']);

    emitEvents(child, [RULES_BROKEN]);
    other(child);
    child.emit('close', 0, null);

    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('spent');
  });

  it('another line BEFORE the job-error also keeps the token spent', async () => {
    seedOneZero();
    const child = makeFakeChild(4242);
    mocks.spawn.mockReturnValue(child);
    await startSyncJob(['acct-2']);

    emitEvents(child, [
      { v: 1, accountId: 'acct-2', type: 'phase', phase: 'connect' },
      RULES_BROKEN,
    ]);
    child.emit('close', 0, null);

    expect(oneZeroTokenState('OneZero', 'TOKEN')).toBe('spent');
  });
});

describe('startSyncJob — the spawn error is redacted like every other log', () => {
  it('redacts err.message before logging a child "error"', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.redact.mockImplementation((s: string) => s.replace('PASSWORD', '[REDACTED]'));
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    child.emit('error', new Error('spawn failed near PASSWORD'));

    expect(errorSpy).toHaveBeenCalledWith('[sync-cli spawn error]', 'spawn failed near [REDACTED]');
  });
});

describe('startSyncJob — a throw after the spawn never orphans the worker', () => {
  it('kills the child, keeps the entry until it closes, resolves a failed job, and a later start waits (max live 1)', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    __setLifecycleTimingsForTests({ previousWorkerWaitMs: 3000 });
    seedHapoalim();
    let live = 0;
    let max = 0;
    const children: FakeChild[] = [];
    mocks.spawn.mockImplementation(() => {
      const child = makeFakeChild(3000 + children.length);
      if (children.length === 0) {
        // Something AFTER the spawn throws: the JobSpec write.
        child.stdin.end.mockImplementation(() => {
          throw new Error('setup exploded');
        });
      }
      children.push(child);
      live += 1;
      max = Math.max(max, live);
      child.once('close', () => {
        live -= 1;
      });
      return child;
    });

    const { jobId } = await startSyncJob(['acct-1']); // resolves — no rethrow

    const state = getJob(jobId);
    expect(state?.status).toBe('error');
    expect(state?.accounts.every((a) => a.phase === 'error')).toBe(true);
    expect(state?.accounts[0]?.error?.message).toMatch(/setup failed/i);
    expect(killSpy).toHaveBeenCalledWith(-3000, 'SIGTERM');
    expect(errorSpy.mock.calls.some((c) => String(c[1]).includes('setup exploded'))).toBe(true);

    // The entry stays, so the next start can see (and wait for) the live child.
    const next = startSyncJob(['acct-1']);
    await realSleep(150);
    expect(getJob(jobId)).not.toBeNull();
    expect(mocks.spawn).toHaveBeenCalledTimes(1);

    children[0]?.emit('close', null, 'SIGTERM');
    await next;

    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(max).toBe(1);
  });
});

describe('startSyncJob — stderr is decoded across chunk boundaries', () => {
  it('a Hebrew string split mid-character on stderr is logged intact (and still redacted)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.redact.mockImplementation((s: string) => s.replace('SECRET', '[x]'));
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    const wire = Buffer.from('חשבון SECRET נכשל\n');
    const split = wire.indexOf(Buffer.from('ח')) + 1; // one byte into a two-byte letter

    child.stderr.emit('data', wire.subarray(0, split));
    child.stderr.emit('data', wire.subarray(split));

    const logged = errorSpy.mock.calls
      .filter((c) => c[0] === '[sync-cli]')
      .map((c) => String(c[1]));
    expect(logged.join('')).toBe('חשבון [x] נכשל');
    expect(logged.join('')).not.toContain('�');
  });
});

describe('startSyncJob — stderr is redacted by LINE, not by chunk', () => {
  const stderrLogs = (calls: unknown[][]): string[] =>
    calls.filter((c) => c[0] === '[sync-cli]').map((c) => String(c[1]));

  it('a registered secret split across two chunks is logged fully masked, with no fragment of it', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.redact.mockImplementation((s: string) => s.replace(/password123/g, '[x]'));
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    child.stderr.emit('data', Buffer.from('login failed for pass'));
    child.stderr.emit('data', Buffer.from('word123 on retry\n'));

    expect(stderrLogs(errorSpy.mock.calls)).toEqual(['login failed for [x] on retry']);
    const everything = JSON.stringify(errorSpy.mock.calls);
    expect(everything).not.toContain('pass');
    expect(everything).not.toContain('word123');
  });

  it('two complete lines and a partial third: the lines log now (one call each), the third on close', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    child.stderr.emit('data', Buffer.from('first\nsecond\nthi'));
    expect(stderrLogs(errorSpy.mock.calls)).toEqual(['first', 'second']);

    child.stderr.emit('data', Buffer.from('rd')); // still no newline
    expect(stderrLogs(errorSpy.mock.calls)).toEqual(['first', 'second']);

    child.emit('close', 0, null);
    expect(stderrLogs(errorSpy.mock.calls)).toEqual(['first', 'second', 'third']);
  });

  it('an unterminated run longer than the cap is flushed (redacted), not held forever', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.redact.mockImplementation((s: string) => s.replace(/SECRET/g, '[x]'));
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    child.stderr.emit('data', Buffer.from('SECRET'.repeat(Math.ceil((1.2 * 1024 * 1024) / 6))));

    const logged = stderrLogs(errorSpy.mock.calls);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('[x]');
    expect(logged[0]).not.toContain('SECRET');
    child.stderr.emit('data', Buffer.from('after\n')); // reading resumes with a fresh tail
    expect(stderrLogs(errorSpy.mock.calls)).toEqual([logged[0], 'after']);
  });
});

describe('startSyncJob — timings', () => {
  const specOf = (
    child: FakeChild
  ): { jobId?: string; requestedAt?: number; timingsDir?: string } =>
    JSON.parse(itemAt(child.stdin.end.mock.calls, 0)[0] as string) as {
      jobId?: string;
      requestedAt?: number;
      timingsDir?: string;
    };

  it('names the job, the time it was requested and the timings folder in the JobSpec', async () => {
    const before = Date.now();
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    const spec = specOf(child);
    expect(spec.jobId).toBe(jobId);
    expect(spec.requestedAt).toBeGreaterThanOrEqual(before);
    expect(spec.requestedAt).toBeLessThanOrEqual(Date.now());
    expect(spec.timingsDir).toBe(`${getProjectRoot()}/data/sync-timings`);
  });

  it('carries the request time while running, and the finish time once the job ends', async () => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    const running = getJob(jobId);
    expect(running?.startedAt).toBe(specOf(child).requestedAt);
    expect(running?.finishedAt).toBeUndefined();

    finishJob(child, [MAPPING_HAPOALIM.ynabAccountId]);

    const done = getJob(jobId);
    expect(done?.status).toBe('done');
    expect(done?.startedAt).toBe(running?.startedAt);
    expect(done?.finishedAt).toBeGreaterThanOrEqual(done!.startedAt!);
  });

  it('carries both times on a job that failed before spawning', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings: [MAPPING_HAPOALIM] });
    mocks.getYnabToken.mockImplementation(() => {
      throw new CredentialsNotLoadedError();
    });
    const { jobId } = await startSyncJob(['acct-1']);
    const job = getJob(jobId);
    expect(job?.status).toBe('error');
    expect(job?.startedAt).toBeDefined();
    expect(job?.finishedAt).toBeGreaterThanOrEqual(job!.startedAt!);
  });
});

// Puppeteer launches Chromium DETACHED: it leads a process group of its own, so the worker's
// group kill never reaches it. Only Puppeteer's handlers inside the worker close it, and a
// SIGKILLed worker runs none of them. The worker therefore reports every child it spawns
// (`child-spawned` / `child-exited`), and the server SIGKILLs the group of every child still
// open when the worker closes (DECISIONS #84, sync-jobs.ts rule 11).
describe('startSyncJob — the browser a killed worker leaves behind', () => {
  it('a worker SIGKILLed with its browser open: the browser group is SIGKILLed when the worker closes', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5100 });

    emitEvents(child, [spawned(5200)]);
    expect(killSpy).not.toHaveBeenCalled(); // a live worker's browser is the worker's business

    child.emit('close', null, 'SIGKILL');

    expect(killSpy).toHaveBeenCalledWith(-5200, 'SIGKILL');
  });

  it('cancel → SIGTERM → SIGKILL escalation → close: the worker group, then the browser group', async () => {
    vi.useFakeTimers();
    try {
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
      const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5101 });
      emitEvents(child, [
        { v: 1, accountId: 'acct-1', type: 'phase', phase: 'connect' },
        spawned(5201),
      ]);

      cancelJob(jobId);
      vi.advanceTimersByTime(5000); // the worker ignored SIGTERM (a blocked event loop)
      expect(killSpy.mock.calls).toEqual([
        [-5101, 'SIGTERM'],
        [-5101, 'SIGKILL'],
      ]);

      child.emit('close', null, 'SIGKILL');

      expect(killSpy.mock.calls.at(-1)).toEqual([-5201, 'SIGKILL']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the watchdog path reaps the browser too', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    __setLifecycleTimingsForTests({ workerSilenceLimitMs: 150 });
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5102 });
    emitEvents(child, [spawned(5202)]);

    await vi.waitFor(() => expect(killSpy).toHaveBeenCalledWith(-5102, 'SIGTERM'));
    expect(getJob(jobId)?.status).toBe('error');

    child.emit('close', null, 'SIGKILL');
    expect(killSpy).toHaveBeenCalledWith(-5202, 'SIGKILL');
  });

  it('a browser the worker reported exited is never signalled', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5103 });

    emitEvents(child, [spawned(5203), spawned(5303), exited(5203)]);
    child.emit('close', null, 'SIGKILL');

    expect(killSpy.mock.calls).toEqual([[-5303, 'SIGKILL']]);
  });

  it('a clean run that closed its browser signals nothing at all', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5104 });

    emitEvents(child, [spawned(5204), exited(5204)]);
    finishJob(child, ['acct-1']);

    expect(killSpy).not.toHaveBeenCalled();
  });

  it('the browser group is signalled BEFORE the next worker can spawn (Cancel, then Sync)', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    __setLifecycleTimingsForTests({ previousWorkerWaitMs: 3000 });
    seedHapoalim();
    const tracker = trackSpawns();
    const first = await startSyncJob(['acct-1']);
    const firstChild = tracker.children[0];
    if (!firstChild) throw new Error('no first child');
    emitEvents(firstChild, [spawned(5205)]);
    cancelJob(first.jobId);

    const second = startSyncJob(['acct-1']);
    await realSleep(100);
    firstChild.emit('close', null, 'SIGKILL');
    await second;

    const reapAt =
      killSpy.mock.invocationCallOrder[
        killSpy.mock.calls.findIndex(([pid, signal]) => pid === -5205 && signal === 'SIGKILL')
      ];
    const secondSpawnAt = itemAt(mocks.spawn.mock.invocationCallOrder, 1);
    expect(reapAt).toBeDefined();
    expect(secondSpawnAt).toBeDefined();
    expect(reapAt).toBeLessThan(secondSpawnAt);
  });

  it('child reports never reach the job state', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5106 });
    const before = getJob(jobId);

    emitEvents(child, [spawned(5206), exited(5206)]);

    expect(getJob(jobId)).toEqual(before);
  });

  it('never signals a reported pid that is not a safe process-group id (-1 would be every process the user owns)', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5107 });

    emitEvents(child, [
      spawned(0),
      spawned(1),
      spawned(-5),
      spawned(5.5),
      spawned('5208'),
      spawned(Number.MAX_SAFE_INTEGER + 2),
      spawned(undefined),
      spawned(2 ** 31), // not a pid: above int32, so never left to Node's own range check
      spawned(2 ** 32 + 1), // truncates to -1 as an int32
      spawned(process.pid), // the server itself
      spawned(process.ppid), // its parent (the launcher)
      spawned(5107), // the worker: its group is the server's to kill, never as a "child"
    ]);
    child.emit('close', null, 'SIGKILL');

    expect(killSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith('[sync-cli malformed line]', expect.any(String));
  });

  it('logs a rejected report as a fixed description, never the raw line', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5110 });

    child.stdout.emit(
      'data',
      Buffer.from(JSON.stringify({ v: 1, type: 'child-spawned', pid: 'x', note: 'MARKER' }) + '\n')
    );

    const logged = errorSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
    expect(logged).toContain('[sync-cli malformed line]');
    expect(logged).not.toContain('MARKER');
  });

  it('keeps at most MAX_WORKER_CHILDREN reported children per job; the rest are logged and never signalled', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5111 });
    expect(MAX_WORKER_CHILDREN).toBe(16); // a job has one Chromium at a time; 16 is headroom
    const pids = Array.from({ length: MAX_WORKER_CHILDREN + 4 }, (_, i) => 6000 + i);

    emitEvents(child, pids.map(spawned));
    child.emit('close', null, 'SIGKILL');

    expect(killSpy.mock.calls).toEqual(
      pids.slice(0, MAX_WORKER_CHILDREN).map((pid) => [-pid, 'SIGKILL'])
    );
  });

  it('the exit hook also SIGKILLs the browser group of a live worker', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5108 });
    emitEvents(child, [spawned(5209)]);

    killRunningJobs();

    expect(killSpy.mock.calls).toEqual([
      [-5108, 'SIGTERM'],
      [-5209, 'SIGKILL'],
    ]);
  });
});

// A SIGKILLed or crashed worker also leaves Puppeteer's temporary browser profile on disk, cookies
// included: only Puppeteer's handlers inside the worker remove it. So each worker gets a private
// directory for those profiles (`PUPPETEER_TMP_DIR`), and the server removes it, with whatever a
// killed browser left in it, when the worker closes (DECISIONS #86, sync-jobs.ts rule 12).
describe('startSyncJob — the browser profiles a killed worker leaves behind', () => {
  let tmpParent: string;

  beforeEach(() => {
    tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-jobs-profiles-'));
    vi.stubEnv('TMPDIR', tmpParent); // os.tmpdir() reads it on every call (POSIX)
  });
  afterEach(() => {
    fs.rmSync(tmpParent, { recursive: true, force: true });
  });

  /** The env the n-th spawn was given. */
  function spawnEnvOf(n: number): Record<string, string | undefined> {
    const options = mocks.spawn.mock.calls[n]?.[2] as
      { env?: Record<string, string | undefined> } | undefined;
    return options?.env ?? {};
  }

  /** The `PUPPETEER_TMP_DIR` the n-th spawn was given. */
  function browserTmpDirOf(n = 0): string {
    const dir = spawnEnvOf(n).PUPPETEER_TMP_DIR;
    if (dir === undefined) throw new Error(`spawn #${n} was given no PUPPETEER_TMP_DIR`);
    return dir;
  }

  /** What a SIGKILLed worker leaves in it: one Puppeteer profile, with a cookie store. */
  function leaveProfile(dir: string): void {
    const profile = path.join(dir, 'puppeteer_dev_chrome_profile-AbC123', 'Default');
    fs.mkdirSync(profile, { recursive: true });
    fs.closeSync(fs.openSync(path.join(profile, 'Cookies'), 'w'));
  }

  it('each worker gets a private directory of its own in the OS temp directory, and keeps the rest of the env', async () => {
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5400 });
    const first = browserTmpDirOf(0);

    expect(path.dirname(first)).toBe(tmpParent);
    expect(path.basename(first)).toMatch(/^ynab-sync-browser-/);
    expect(fs.statSync(first).mode & 0o777).toBe(0o700); // cookies: owner only
    expect(spawnEnvOf(0).PATH).toBe(process.env.PATH);

    finishJob(child, ['acct-1']);
    await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5401 });

    expect(browserTmpDirOf(1)).not.toBe(first);
  });

  it('a SIGKILLed worker: its leftover profile is removed when it closes, after its browser group is killed', async () => {
    let dir = '';
    const existedAtReap: boolean[] = [];
    vi.spyOn(process, 'kill').mockImplementation((pid: number) => {
      if (pid === -5500) existedAtReap.push(fs.existsSync(dir));
      return true;
    });
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5410 });
    dir = browserTmpDirOf();
    emitEvents(child, [spawned(5500)]);
    leaveProfile(dir);

    child.emit('close', null, 'SIGKILL');

    expect(fs.existsSync(dir)).toBe(false);
    expect(existedAtReap).toEqual([true]); // removed after the browser was killed, not before
  });

  it('a clean run removes its (empty) directory too', async () => {
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5411 });
    const dir = browserTmpDirOf();

    finishJob(child, ['acct-1']);

    expect(fs.existsSync(dir)).toBe(false);
  });

  it("the exit hook removes a live worker's directory", async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5412 });
    const dir = browserTmpDirOf();
    leaveProfile(dir);

    killRunningJobs();

    expect(fs.existsSync(dir)).toBe(false);
  });

  it('a spawn that fails with no pid removes it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    seedHapoalim();
    const broken = makePidlessChild();
    mocks.spawn.mockReturnValue(broken);
    await startSyncJob(['acct-1']);
    const dir = browserTmpDirOf();

    broken.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));

    expect(fs.existsSync(dir)).toBe(false);
  });

  it('spawn() itself throwing leaves no directory behind', async () => {
    seedHapoalim();
    mocks.spawn.mockImplementation(() => {
      throw new Error('spawn exploded');
    });

    await expect(startSyncJob(['acct-1'])).rejects.toThrow('spawn exploded');

    expect(fs.readdirSync(tmpParent)).toEqual([]);
  });

  it('a directory that cannot be removed is logged, and the close still completes', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5413 });
    const dir = browserTmpDirOf();
    leaveProfile(dir);
    fs.chmodSync(tmpParent, 0o500); // the parent refuses the removal (EACCES)
    try {
      child.emit('close', null, 'SIGKILL');
    } finally {
      fs.chmodSync(tmpParent, 0o700);
    }

    expect(warnSpy).toHaveBeenCalledWith(
      '[sync-cli] could not remove the browser profile directory',
      expect.any(String)
    );
    expect(getJob(jobId)?.status).toBe('error'); // the close was still recorded
  });
});

describe('startSyncJob — the log file (DECISIONS #125)', () => {
  let logRoot: string;
  let logDir: string;
  const logText = async (): Promise<string> => {
    await flushLogFile();
    return readableLog(await fs.promises.readFile(path.join(logDir, LOG_FILE_NAME), 'utf-8'));
  };

  beforeEach(async () => {
    logRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sync-jobs-log-'));
    logDir = path.join(logRoot, 'data', 'logs');
    configureLogFile({ dir: logDir });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await flushLogFile();
    configureLogFile(null);
    await fs.promises.rm(logRoot, { recursive: true, force: true });
  });

  it('appends each worker stderr line with the job id, the unterminated tail on close', async () => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    child.stderr.emit('data', Buffer.from('[sync] provider-rules: no rules\nsecond li'));
    child.stderr.emit('data', Buffer.from('ne\nthe tail'));
    finishJob(child, ['acct-1']);

    const lines = (await logText()).split('\n').filter((l) => l.includes(' stderr: '));
    expect(lines.map((l) => l.replace(/^\S+ /, ''))).toEqual([
      `worker job=${jobId} stderr: [sync] provider-rules: no rules`,
      `worker job=${jobId} stderr: second line`,
      `worker job=${jobId} stderr: the tail`,
    ]);
  });

  it('a secret split across two stderr chunks reaches the file masked, with no fragment of it', async () => {
    mocks.redact.mockImplementation((s: string) => s.replace(/password123/g, '[x]'));
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);

    child.stderr.emit('data', Buffer.from('login failed for pass'));
    child.stderr.emit('data', Buffer.from('word123 on retry\n'));
    finishJob(child, ['acct-1']);

    const text = await logText();
    expect(text).toContain(`worker job=${jobId} stderr: login failed for [x] on retry`);
    expect(text).not.toContain('pass');
    expect(text).not.toContain('word123');
  });

  it('records output it cannot use by its kind, never by its text', async () => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    child.stdout.emit('data', Buffer.from('Cafe Example 41.90\n'));
    finishJob(child, ['acct-1']);
    await flushLogFile();

    const text = await fs.promises.readFile(path.join(logDir, LOG_FILE_NAME), 'utf-8');
    const records = logRecordsOf(text).filter((r) => r.event === 'worker.output_unusable');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      jobId,
      error: { code: 'WORKER_OUTPUT_UNUSABLE' },
      attrs: { why: 'malformed' },
    });
    expect(text).not.toContain('Cafe Example');
  });

  it.each([
    ['could not be started', 'spawn', (child: FakeChild) => child.emit('error', new Error('no'))],
    [
      'did not take its job',
      'stdin',
      (child: FakeChild) => child.stdin.emit('error', new Error('no')),
    ],
  ])('records a worker that %s', async (_what, stage, fail) => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    fail(child);
    child.emit('close', 1, null);
    await flushLogFile();

    const text = await fs.promises.readFile(path.join(logDir, LOG_FILE_NAME), 'utf-8');
    const records = logRecordsOf(text).filter((r) => r.event === 'worker.spawn_failed');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      jobId,
      error: { code: 'WORKER_SPAWN_FAILED', message: 'no' },
      attrs: { stage },
    });
  });

  it('records a job that failed as a whole (a config file it cannot use), once', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({
      ok: false,
      reason: 'invalid',
      message: 'config/accounts.json is not valid JSON',
    });
    const { jobId } = await startSyncJob(['acct-1']);

    const lines = (await logText()).split('\n').filter((l) => l.includes(`job=${jobId}`));
    expect(lines.filter((l) => l.includes('[sync] job failed [config]'))).toEqual([
      expect.stringContaining(
        `server job=${jobId} error job.failed [JOB_FAILED]: [sync] job failed [config]: config/accounts.json is not valid JSON`
      ),
    ]);
  });

  it('records the job: its start, each account that failed and why, and its end', async () => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM, MAPPING_ONEZERO]);
    emitEvents(child, [
      {
        v: 1,
        accountId: 'acct-1',
        type: 'account-done',
        fetched: 2,
        matched: 2,
        neu: 0,
        pending: 0,
      },
      {
        v: 1,
        accountId: 'acct-2',
        type: 'account-error',
        errorType: 'blocked',
        message: 'Sign-in failed — the bank refused the request',
      },
      { v: 1, accountId: '', type: 'all-done' },
    ]);
    child.emit('close', 0, null);

    const text = await logText();
    expect(text).toContain(
      `server job=${jobId} info job.started: [sync] job started: 2 account(s) (hapoalim, oneZero)`
    );
    expect(text).toContain(
      `server job=${jobId} warn job.account_failed [BANK_BLOCKED]: [sync] account acct-2 (oneZero) failed [blocked]: Sign-in failed — the bank refused the request`
    );
    expect(text).toContain(
      `server job=${jobId} info job.completed: [sync] job done: 1 account(s) synced, 1 failed`
    );
    expect(text).not.toContain('Checking - One Zero'); // account names stay out of the log
  });

  it('logs a retry that is out of date with its own code', async () => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    emitEvents(child, [
      {
        v: 1,
        accountId: 'acct-1',
        type: 'account-error',
        errorType: 'stale',
        message: 'A newer sync session superseded the partial sync.',
      },
      { v: 1, accountId: '', type: 'all-done' },
    ]);
    child.emit('close', 0, null);

    expect(await logText()).toContain(
      `server job=${jobId} warn job.account_failed [RETRY_OUT_OF_DATE]: [sync] account acct-1 (hapoalim) failed [stale]`
    );
  });

  it("writes the job's end once, however many commits follow it", async () => {
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    cancelJob(jobId); // terminal: the end line
    // A dying worker still flushes lines: each folds through the same commit.
    emitEvents(child, [
      { v: 1, accountId: 'acct-1', type: 'phase', phase: 'fetch' },
      { v: 1, accountId: '', type: 'all-done' },
    ]);
    child.emit('close', null, 'SIGTERM');

    const ends = (await logText()).split('\n').filter((l) => l.includes('[sync] job '));
    expect(ends.filter((l) => !l.includes('job started'))).toHaveLength(1);
  });

  const records = async (): Promise<LogRecord[]> => {
    await flushLogFile();
    return logRecordsOf(await fs.promises.readFile(path.join(logDir, LOG_FILE_NAME), 'utf-8'));
  };
  const oneOf = async (event: string): Promise<LogRecord> => {
    const found = (await records()).filter((r) => r.event === event);
    expect(found.map((r) => r.msg)).toHaveLength(1);
    return itemAt(found, 0);
  };

  it("keeps a job's records in the trace of the request that started it, to the end", async () => {
    const request = newTrace();
    const { child, jobId } = await runWithTrace(request, () =>
      startJobWithFakeChild([MAPPING_HAPOALIM])
    );
    // The worker is told the job's place in that trace.
    const spec = JSON.parse(itemAt(child.stdin.end.mock.calls, 0)[0] as string) as {
      traceparent?: string;
    };
    const worker = traceFromHeader(spec.traceparent);
    expect(worker.traceId).toBe(request.traceId);
    const line = runWithTrace(worker, () => workerRecordLine('worker.started', { msg: 'hello' }));
    child.stderr.emit('data', Buffer.from(`${line}\nplain text\n`));
    finishJob(child, ['acct-1']); // later, outside the request

    const ofJob = (await records()).filter((r) => r.jobId === jobId);
    expect(ofJob.map((r) => r.event)).toEqual([
      'job.started',
      'worker.spawned',
      'worker.started',
      'worker.stderr',
      'job.completed',
      'worker.exited',
    ]);
    expect(new Set(ofJob.map((r) => r.traceId))).toEqual(new Set([request.traceId]));
    const started = itemAt(ofJob, 2);
    expect(started).toMatchObject({ service: 'worker', spanId: worker.spanId });
    expect(started.parentSpanId).toBe(itemAt(ofJob, 0).spanId);
  });

  it("reads the worker's record before it redacts it, so a redacted text cannot break it", async () => {
    // What redaction does to a quoted secret: it takes the backslash JSON put before the quote.
    mocks.redact.mockImplementation((s: string) => s.replace(/(token=)[^\s"&]+/g, '$1[x]'));
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    const error = new Error('Navigation to "https://bank.example/x/token=abc" failed');
    const line = workerRecordLine('worker.crashed', {
      msg: 'crashed',
      error,
      code: 'WORKER_CRASHED',
      attrs: { origin: 'main' },
    });
    child.stderr.emit('data', Buffer.from(`${line}\n`));
    expect((await oneOf('worker.crashed')).error?.message).toContain('failed');
  });

  it('gives a job that no request started a trace of its own', async () => {
    await startJobWithFakeChild([MAPPING_HAPOALIM]);
    expect((await oneOf('job.started')).traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('says how a worker that died in the middle of its job ended', async () => {
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5150 });
    child.emit('close', null, 'SIGKILL');

    expect(await oneOf('worker.died')).toMatchObject({
      level: 'error',
      error: { code: 'WORKER_DIED' },
      attrs: { pid: 5150, signal: 'SIGKILL' },
    });
    expect(await oneOf('job.failed')).toMatchObject({ attrs: { failed: 1, synced: 0 } });
  });

  it('says how a worker ended after its job was over, and does not call it a failure', async () => {
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5151 });
    finishJob(child, ['acct-1']);
    expect(await oneOf('worker.exited')).toMatchObject({ attrs: { pid: 5151, exitCode: 0 } });
    expect((await records()).filter((r) => r.level === 'error')).toEqual([]);
  });

  it('records a cancel in the trace of the click, and each signal in the trace of the job', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM], { pid: 5152 });
    const click = newTrace();
    runWithTrace(click, () => cancelJob(jobId));
    child.emit('close', null, 'SIGTERM');

    expect(await oneOf('job.cancel_requested')).toMatchObject({
      jobId,
      traceId: click.traceId,
      attrs: { workerRunning: true },
    });
    const signal = await oneOf('worker.signalled');
    expect(signal.attrs).toEqual({
      target: 'worker',
      pid: 5152,
      signal: 'SIGTERM',
      delivered: true,
    });
    expect(signal.traceId).toBe((await oneOf('job.started')).traceId);
    expect((await oneOf('job.cancelled')).attrs).toMatchObject({ failed: 1 });
    expect((await records()).filter((r) => r.event === 'worker.died')).toEqual([]);
  });

  it('says when a signal reached nothing', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    });
    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    cancelJob(jobId);
    child.emit('close', null, 'SIGTERM');
    expect((await oneOf('worker.signalled')).attrs).toMatchObject({ delivered: false });
  });

  it('names a silent worker before it stops it', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    __setLifecycleTimingsForTests({ workerSilenceLimitMs: 20 });
    const { child } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    await realSleep(60);
    child.emit('close', null, 'SIGTERM');
    expect(await oneOf('worker.silent')).toMatchObject({
      error: { code: 'WORKER_SILENT' },
      attrs: { limitMs: 20 },
    });
  });

  it('tells the screen where the log is while the server writes one, and only then', async () => {
    const { jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    expect(getJob(jobId)?.logFile).toBe('data/logs/events.jsonl');

    configureLogFile(null);
    expect(getJob(jobId)).not.toHaveProperty('logFile');
  });

  it('a log directory that cannot be written never fails the job', async () => {
    await fs.promises.mkdir(path.join(logRoot, 'data'), { recursive: true });
    await fs.promises.writeFile(logDir, 'a file where the directory should be');
    configureLogFile({ dir: logDir });

    const { child, jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    child.stderr.emit('data', Buffer.from('a diagnostic\n'));
    finishJob(child, ['acct-1']);
    await flushLogFile();

    expect(getJob(jobId)?.status).toBe('done');
    expect(getJob(jobId)?.accounts[0]?.phase).toBe('done');
    expect(getJob(jobId)).not.toHaveProperty('logFile'); // no hint at a log that is not written
  });
});

// DECISIONS #130: the worker gets an allow-list, never the server's whole environment. A REAL
// process stands in for the worker, spawned with exactly the options `startSyncJob` built (env
// included); it writes the names of its environment to a file and exits.
describe("startSyncJob — the worker's environment is an allow-list (DECISIONS #130)", () => {
  /** CommonJS for `node -e`: the env's NAMES (never values) to argv[1], written whole then renamed. */
  const PRINT_ENV_KEYS = [
    "const fs = require('fs');",
    'const out = process.argv[1];',
    "fs.writeFileSync(out + '.tmp', JSON.stringify(Object.keys(process.env).sort()));",
    "fs.renameSync(out + '.tmp', out);",
  ].join('\n');

  it.skipIf(process.platform === 'win32')(
    'a real worker stand-in sees what the worker needs, and no planted secret',
    async () => {
      const { spawn: realSpawn } =
        await vi.importActual<typeof import('child_process')>('child_process');
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-jobs-env-'));
      const outFile = path.join(outDir, 'env-keys.json');
      try {
        // Planted in the SERVER's environment (invented values).
        vi.stubEnv('SOME_API_TOKEN', 'invented-planted-token');
        vi.stubEnv('OP_SERVICE_ACCOUNT_TOKEN', 'invented-op-token');
        vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'invented-cloud-key');
        vi.stubEnv('NODE_OPTIONS', '--no-deprecation');
        vi.stubEnv('YNAB_SYNC_FAKE_CREDENTIALS', '1');
        vi.stubEnv('HTTPS_PROXY', 'http://proxy.invalid:3128');
        vi.stubEnv('LC_MEASUREMENT', 'he_IL.UTF-8');
        vi.stubEnv('YNAB_SYNC_TEST_YNAB_BASE_URL', 'http://127.0.0.1:9');
        // Puppeteer's debug output logs every browser protocol message, a typed password one
        // character per event: never passed to the worker.
        vi.stubEnv('DEBUG', 'puppeteer:*');
        vi.stubEnv('DEBUG_COLORS', '1');
        seedHapoalim();
        const spawnedWith: SpawnOptions[] = [];
        mocks.spawn.mockImplementation((_cmd: string, _args: string[], options: SpawnOptions) => {
          spawnedWith.push(options);
          return realSpawn(process.execPath, ['-e', PRINT_ENV_KEYS, outFile], options);
        });

        const { jobId } = await startSyncJob(['acct-1']);
        // The stand-in writes nothing to stdout, so the job ends as a worker that died.
        await vi.waitFor(() => expect(getJob(jobId)?.status).not.toBe('running'), {
          timeout: 10_000,
        });

        const keys = JSON.parse(fs.readFileSync(outFile, 'utf8')) as string[];
        for (const absent of [
          'SOME_API_TOKEN',
          'OP_SERVICE_ACCOUNT_TOKEN',
          'AWS_SECRET_ACCESS_KEY',
          'NODE_OPTIONS',
          'YNAB_SYNC_FAKE_CREDENTIALS',
          'DEBUG',
          'DEBUG_COLORS',
        ]) {
          expect(keys).not.toContain(absent);
        }
        for (const present of [
          'PATH',
          'HOME',
          'HTTPS_PROXY',
          'LC_MEASUREMENT',
          'PUPPETEER_TMP_DIR', // the per-job browser directory the server set (DECISIONS #86)
          'YNAB_SYNC_ONEZERO_CLIENT_PEM', // pinned from the project root (DECISIONS #119)
          'YNAB_SYNC_TEST_YNAB_BASE_URL', // read by the worker
        ]) {
          expect(keys).toContain(present);
        }
        // Nothing but the allow-list reached the process.
        expect(keys.filter((k) => !isWorkerEnvName(k))).toEqual([]);
        expect(Object.keys(spawnedWith[0]?.env ?? {}).sort()).toEqual(keys);
      } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
      }
    }
  );
});

describe('startSyncJob — a balance check (kind "check")', () => {
  interface SpecShape {
    kind?: string;
    checksDir?: string;
    accounts: { ynabAccountId: string; startDate: string }[];
  }
  const specOf = (child: FakeChild): SpecShape =>
    JSON.parse(itemAt(child.stdin.end.mock.calls, 0)[0] as string) as SpecShape;

  const waitingSummary = (
    ynabAccountId: string,
    waiting: { new: number; pendingUpdates: number }
  ) => sessionSummary({ ynabAccountId, status: 'pending_review', waiting });

  function seed(mappings: SyncAccountMapping[]) {
    mocks.loadSyncAccounts.mockResolvedValue({ ok: true, mappings });
    mocks.getYnabToken.mockReturnValue('YNAB_TOKEN');
    mocks.getBankCredentialsMap.mockReturnValue({
      Hapoalim: { userCode: 'U', password: 'P' },
      'Isracard-Alex': { id: 'I', card6Digits: 'C', password: 'P' },
      Max: { username: 'U', password: 'P' },
    });
  }

  it('a check job carries its kind into state and spec, with the 12-month start and the checks directory', async () => {
    seed([MAPPING_HAPOALIM]);
    const child = makeFakeChild();
    mocks.spawn.mockReturnValue(child);

    const { jobId } = await startSyncJob(['acct-1'], { kind: 'check' });

    expect(getJob(jobId)?.kind).toBe('check');
    const spec = specOf(child);
    expect(spec.kind).toBe('check');
    expect(spec.checksDir).toBe(path.join(getProjectRoot(), 'data', 'reconcile', 'checks'));
    expect(itemAt(spec.accounts, 0).startDate).toBe(syncLookbackStart(SYNC_MONTHS_MAX));
  });

  it('a sync job writes no kind, and the checks directory', async () => {
    seed([MAPPING_HAPOALIM]);
    const child = makeFakeChild();
    mocks.spawn.mockReturnValue(child);

    const { jobId } = await startSyncJob(['acct-1']);

    expect(getJob(jobId)?.kind).toBeUndefined();
    const spec = specOf(child);
    expect(spec).not.toHaveProperty('kind');
    expect(spec.checksDir).toBe(path.join(getProjectRoot(), 'data', 'reconcile', 'checks'));
    expect(mocks.listSessions).not.toHaveBeenCalled();
  });

  it('runningJobKind names the running job, a check or a sync, and null when none runs', async () => {
    expect(runningJobKind()).toBeNull();
    seed([MAPPING_HAPOALIM]);
    mocks.spawn.mockReturnValue(makeFakeChild());

    await startSyncJob(['acct-1'], { kind: 'check' });
    expect(runningJobKind()).toBe('check');

    __resetJobsForTests();
    expect(runningJobKind()).toBeNull();
    seed([MAPPING_HAPOALIM]);
    mocks.spawn.mockReturnValue(makeFakeChild());
    await startSyncJob(['acct-1']);
    expect(runningJobKind()).toBe('sync');
  });

  it('a check refuses an account with a waiting session before any spawn', async () => {
    seed([MAPPING_HAPOALIM]);
    mocks.listSessions.mockResolvedValue([waitingSummary('acct-1', { new: 2, pendingUpdates: 0 })]);

    const { jobId } = await startSyncJob(['acct-1'], { kind: 'check' });

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.getYnabToken).not.toHaveBeenCalled();
    const job = getJob(jobId);
    expect(job?.kind).toBe('check');
    expect(job?.status).toBe('done');
    expect(itemAt(job?.accounts ?? [], 0).error).toEqual({
      type: 'config',
      message:
        "Finish reviewing this account's waiting sync first: the balance cannot match while its rows are not in YNAB.",
    });
  });

  it('a check refuses only the waiting account and checks the rest', async () => {
    seed([MAPPING_HAPOALIM, MAPPING_MAX]);
    mocks.listSessions.mockResolvedValue([waitingSummary('acct-1', { new: 0, pendingUpdates: 1 })]);
    const child = makeFakeChild();
    mocks.spawn.mockReturnValue(child);

    const { jobId } = await startSyncJob(['acct-1', 'acct-4'], { kind: 'check' });

    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(specOf(child).accounts.map((a) => a.ynabAccountId)).toEqual(['acct-4']);
    const job = getJob(jobId);
    expect(job?.status).toBe('running');
    expect(job?.accounts.find((a) => a.accountId === 'acct-1')?.error?.message).toBe(
      WAITING_SESSION_REFUSAL
    );
  });

  it('a check of an Isracard account is not refused: it signs in like any other', async () => {
    seed([MAPPING_ISRACARD]);
    const child = makeFakeChild();
    mocks.spawn.mockReturnValue(child);

    const { jobId } = await startSyncJob(['acct-3'], { kind: 'check' });

    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(specOf(child).accounts.map((a) => a.ynabAccountId)).toEqual(['acct-3']);
    expect(getJob(jobId)?.status).toBe('running');
    expect(itemAt(getJob(jobId)?.accounts ?? [], 0).error).toBeUndefined();
  });

  it('a check of an Amex account is not refused either', async () => {
    seed([{ ...MAPPING_ISRACARD, ynabAccountId: 'acct-5', provider: 'amex' }]);
    const child = makeFakeChild();
    mocks.spawn.mockReturnValue(child);

    await startSyncJob(['acct-5'], { kind: 'check' });

    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(specOf(child).accounts.map((a) => a.ynabAccountId)).toEqual(['acct-5']);
  });

  it('a check of Isracard and Max together spawns for both', async () => {
    seed([MAPPING_ISRACARD, MAPPING_MAX]);
    const child = makeFakeChild();
    mocks.spawn.mockReturnValue(child);

    await startSyncJob(['acct-3', 'acct-4'], { kind: 'check' });

    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(
      specOf(child)
        .accounts.map((a) => a.ynabAccountId)
        .sort()
    ).toEqual(['acct-3', 'acct-4']);
  });

  it('a sync of an Isracard account is not refused', async () => {
    seed([MAPPING_ISRACARD]);
    mocks.spawn.mockReturnValue(makeFakeChild());

    await startSyncJob(['acct-3']);

    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });

  it('a waiting session with no pending rows does not refuse the check', async () => {
    seed([MAPPING_HAPOALIM]);
    mocks.listSessions.mockResolvedValue([waitingSummary('acct-1', { new: 0, pendingUpdates: 0 })]);
    mocks.spawn.mockReturnValue(makeFakeChild());

    await startSyncJob(['acct-1'], { kind: 'check' });

    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });

  it('a done session does not refuse the check', async () => {
    seed([MAPPING_HAPOALIM]);
    mocks.listSessions.mockResolvedValue([
      sessionSummary({
        ynabAccountId: 'acct-1',
        status: 'imported',
        waiting: { new: 3, pendingUpdates: 0 },
      }),
    ]);
    mocks.spawn.mockReturnValue(makeFakeChild());

    await startSyncJob(['acct-1'], { kind: 'check' });

    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });

  it('a running sync refuses a check with the sync kind; a running check refuses a sync with the check kind', async () => {
    const { jobId } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
    const err = await startSyncJob(['acct-1'], { kind: 'check' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncAlreadyRunningError);
    expect((err as SyncAlreadyRunningError).jobId).toBe(jobId);
    expect((err as SyncAlreadyRunningError).kind).toBe('sync');

    __resetJobsForTests();
    seed([MAPPING_HAPOALIM]);
    mocks.spawn.mockReturnValue(makeFakeChild());
    const check = await startSyncJob(['acct-1'], { kind: 'check' });
    const err2 = await startSyncJob(['acct-1']).catch((e: unknown) => e);
    expect((err2 as SyncAlreadyRunningError).jobId).toBe(check.jobId);
    expect((err2 as SyncAlreadyRunningError).kind).toBe('check');
  });

  it('a check job never has two live children: a second start is refused while it runs', async () => {
    seed([MAPPING_HAPOALIM]);
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    __setLifecycleTimingsForTests({ previousWorkerWaitMs: 3000 });
    const tracker = trackSpawns();
    const first = await startSyncJob(['acct-1'], { kind: 'check' });
    await expect(startSyncJob(['acct-1'], { kind: 'check' })).rejects.toBeInstanceOf(
      SyncAlreadyRunningError
    );
    cancelJob(first.jobId);
    const second = startSyncJob(['acct-1'], { kind: 'check' });
    await realSleep(150);
    expect(mocks.spawn).toHaveBeenCalledTimes(1); // the cancelled check's child is still alive
    tracker.children[0]?.emit('close', null, 'SIGTERM');
    await second;
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(tracker.maxLive()).toBe(1);
  });
});

describe('sync notifications integration', () => {
  afterEach(() => {
    __resetNotificationSubscribersForTests();
  });

  it('dispatches sign-in-waiting and review-waiting notifications from worker stdout events', async () => {
    const received: SyncNotification[] = [];
    const unsubscribe = subscribeNotifications((n) => received.push(n));
    try {
      const { jobId, child } = await startJobWithFakeChild([MAPPING_HAPOALIM]);
      const send = (ev: SyncEvent) => child.stdout.emit('data', `${JSON.stringify(ev)}\n`);

      send({ v: 1, accountId: 'acct-1', type: 'phase', phase: 'connect' });
      send({ v: 1, accountId: 'acct-1', type: 'phase', phase: 'fetch' });
      expect(received).toEqual([]);

      send({ v: 1, accountId: 'acct-1', type: 'sign-in-waiting' });
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        kind: 'sign-in-waiting',
        href: `/sync?job=${encodeURIComponent(jobId)}`,
      });

      send({ v: 1, accountId: 'acct-1', type: 'account-done', fetched: 5, neu: 4, pending: 1 });
      send({ v: 1, accountId: '', type: 'all-done' });

      expect(received).toHaveLength(2);
      expect(received[1]).toMatchObject({
        kind: 'review-waiting',
        body: '5 transactions waiting to review (Bank Hapoalim).',
        href: '/review?accounts=acct-1',
      });
    } finally {
      unsubscribe();
    }
  });

  it('records months on JobState for sync jobs and omits it for check jobs', async () => {
    const { jobId: syncId, child: syncChild } = await startJobWithFakeChild([MAPPING_HAPOALIM], {
      months: 3,
    });
    expect(getJob(syncId)?.months).toBe(3);
    finishJob(syncChild, ['acct-1']);

    const { jobId: checkId, child: checkChild } = await startJobWithFakeChild([MAPPING_HAPOALIM], {
      kind: 'check',
    });
    expect(getJob(checkId)?.months).toBeUndefined();
    finishJob(checkChild, ['acct-1']);
  });
});
