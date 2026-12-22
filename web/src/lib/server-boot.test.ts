// @vitest-environment node
/**
 * The boot sequence (`bootServer`, called by `src/instrumentation.ts`): the log file first, then
 * the one credential load, then a background prune — and nothing in it can stop the server from
 * booting (DECISIONS #125) — and what the log says about the run itself (`server-run.ts`,
 * DECISIONS #170). Credentials and the session store are mocked; the log file is real.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { configureLogFile, flushLogFile, logBootId } from '@sync/log-file';
import { LOG_FILE_RELATIVE_PATH } from '@sync/log-path';
import type { LogRecord } from '@sync/log-record';
import { logRecord, logRecordsOf, readableLog } from '@sync/test-support';

const mocks = vi.hoisted(() => ({
  root: '',
  rootThrows: false,
  loadCredentials: vi.fn(),
  getCredentialStatus: vi.fn(),
  scheduleSessionPrune: vi.fn(),
  bootDemoMode: vi.fn(),
}));
vi.mock('./demo-boot', () => ({ bootDemoMode: mocks.bootDemoMode }));
vi.mock('./project-root', () => ({
  getProjectRoot: () => {
    if (mocks.rootThrows)
      throw new Error('Could not find the Israeli Bank Sync for YNAB project root');
    return mocks.root;
  },
}));
vi.mock('./credentials', () => ({
  loadCredentials: mocks.loadCredentials,
  getCredentialStatus: mocks.getCredentialStatus,
}));
vi.mock('./session-store', () => ({ scheduleSessionPrune: mocks.scheduleSessionPrune }));

import {
  bootServer as realBootServer,
  configureServerLogFile,
  logRequestError,
} from './server-boot';

const logFile = (): string => path.join(mocks.root, LOG_FILE_RELATIVE_PATH);

/** The boot listens to these instead of this process's own events. */
let events: EventEmitter;
const bootServer = (deps: Parameters<typeof realBootServer>[0] = {}): Promise<void> =>
  realBootServer({ events, ...deps });

/** The log as a person reads it, and as records. */
const readLog = async (): Promise<string> => readableLog(await readFile(logFile(), 'utf-8'));
const readRecords = async (): Promise<LogRecord[]> =>
  logRecordsOf(await readFile(logFile(), 'utf-8'));

beforeEach(async () => {
  events = new EventEmitter();
  mocks.root = await mkdtemp(path.join(tmpdir(), 'server-boot-'));
  mocks.rootThrows = false;
  mocks.loadCredentials.mockReset().mockResolvedValue({ status: 'ready' });
  mocks.getCredentialStatus.mockReset().mockReturnValue({ bankItemNames: ['Max', 'VisaCal'] });
  mocks.scheduleSessionPrune.mockReset();
  mocks.bootDemoMode.mockReset().mockResolvedValue(false); // demo mode off
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  await flushLogFile();
  configureLogFile(null);
  vi.restoreAllMocks();
  await rm(mocks.root, { recursive: true, force: true });
});

describe('bootServer', () => {
  it('opens the log under the project root first, then loads credentials, then schedules a prune', async () => {
    await bootServer();
    await flushLogFile();

    const text = await readLog();
    const lines = text.split('\n').filter(Boolean);
    expect(lines[0]).toContain('server info server.started: [server] starting');
    expect(lines[1]).toContain(
      'server info credentials.loaded: [credentials] loaded OK (2 bank item(s))'
    );
    expect((await stat(path.dirname(logFile()))).mode & 0o777).toBe(0o700);
    expect(mocks.scheduleSessionPrune).toHaveBeenCalledWith('boot');
  });

  it('logs a failed credential load and still finishes the boot', async () => {
    mocks.loadCredentials.mockResolvedValue({ status: 'error', errorMessage: 'op is locked' });
    await expect(bootServer()).resolves.toBeUndefined();
    await flushLogFile();
    expect(await readLog()).toContain(
      'credentials.load_failed [CREDENTIALS_LOAD_FAILED]: [credentials] failed to load: op is locked'
    );
    expect(mocks.scheduleSessionPrune).toHaveBeenCalledWith('boot');
  });

  it('boots without a log file when the project root cannot be found, saying so on the terminal', async () => {
    mocks.rootThrows = true;
    await expect(bootServer()).resolves.toBeUndefined();
    expect(mocks.loadCredentials).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleSessionPrune).toHaveBeenCalledWith('boot');
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain('[log] no log file');
    await expect(stat(logFile())).rejects.toThrow(/ENOENT/);
  });

  it('in demo mode runs the demo boot first and writes the log, its line included, into the demo root', async () => {
    const order: string[] = [];
    mocks.bootDemoMode.mockImplementation(() => {
      order.push('demo');
      return Promise.resolve('[demo] demo boot line');
    });
    mocks.loadCredentials.mockImplementation(() => {
      order.push('credentials');
      return Promise.resolve({ status: 'ready' });
    });
    await bootServer();
    await flushLogFile();

    expect(order).toEqual(['demo', 'credentials']);
    const lines = (await readLog()).split('\n').filter(Boolean);
    expect(lines[0]).toContain('server info server.started: [server] starting');
    expect(lines[1]).toContain('server info: [demo] demo boot line');
  });

  it('stops a demo that fails its checks before the log file, the credentials or the prune', async () => {
    mocks.bootDemoMode.mockRejectedValue(new Error('not the demo root'));
    const exit = vi.fn();
    await bootServer({ exit });

    expect(exit).toHaveBeenCalledWith(1);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain(
      '[demo] refusing to start: not the demo root'
    );
    expect(mocks.loadCredentials).not.toHaveBeenCalled();
    expect(mocks.scheduleSessionPrune).not.toHaveBeenCalled();
    // Nothing written into a root the demo did not prove is its own.
    await expect(stat(path.join(mocks.root, 'data'))).rejects.toThrow(/ENOENT/);
  });
});

describe('what the log says about a server run', () => {
  const recordOf = async (event: string): Promise<LogRecord | undefined> => {
    await flushLogFile();
    return (await readRecords()).find((r) => r.event === event);
  };
  const writeEarlier = async (...records: LogRecord[]): Promise<void> => {
    await mkdir(path.dirname(logFile()), { recursive: true });
    await writeFile(logFile(), records.map((r) => `${JSON.stringify(r)}\n`).join(''));
  };
  const earlierStart = (pid: number): LogRecord =>
    logRecord({ event: 'server.started', bootId: 'bbbbbbbbbbbbbbbb', attrs: { pid } });

  it('names what runs and with which configuration, in one trace with the rest of the boot', async () => {
    vi.stubEnv('YNAB_BUDGET_ID', ' ');
    await bootServer();
    const started = await recordOf('server.started');
    expect(started?.attrs).toMatchObject({
      version: expect.stringMatching(/^\d+\.\d+\.\d+/) as string,
      build: 'unknown', // a test has no build stamp
      node: process.version,
      pid: process.pid,
      demo: false,
      budgetIdConfigured: false,
      configFiles: expect.stringContaining('config/accounts.json: missing') as string,
    });
    const traces = new Set((await readRecords()).map((r) => r.traceId));
    expect(traces).toEqual(new Set([expect.stringMatching(/^[0-9a-f]{32}$/)]));
    vi.unstubAllEnvs();
  });

  it('logs a config file it cannot use, by name, and still boots', async () => {
    await mkdir(path.join(mocks.root, 'config'), { recursive: true });
    await writeFile(path.join(mocks.root, 'config', 'accounts.json'), '{ no');
    await bootServer();
    const unusable = await recordOf('config.unusable');
    expect(unusable).toMatchObject({
      level: 'error',
      error: { code: 'CONFIG_FILE_UNUSABLE' },
      attrs: { file: expect.stringContaining('accounts.json') as string },
    });
    expect((await recordOf('server.started'))?.attrs?.configFiles).toContain('invalid');
    expect(mocks.loadCredentials).toHaveBeenCalledTimes(1);
  });

  it('says when the run before it never stopped', async () => {
    await writeEarlier(earlierStart(2 ** 30)); // above every system's process id limit
    await bootServer();
    expect(await recordOf('server.previous_run_unclean')).toMatchObject({
      level: 'warn',
      error: { code: 'SERVER_STOPPED_UNCLEANLY' },
      attrs: { previousBootId: 'bbbbbbbbbbbbbbbb', pidInUse: false },
    });
  });

  it('does not claim a crash when that process may still be running', async () => {
    await writeEarlier(earlierStart(process.ppid));
    await bootServer();
    const record = await recordOf('server.previous_run_unclean');
    expect(record?.attrs).toMatchObject({ pidInUse: true });
    expect(record?.msg).toContain('may still be running');
  });

  it('says nothing after a clean stop, or on the first run', async () => {
    await writeEarlier(
      earlierStart(2 ** 30),
      logRecord({ event: 'server.stopped', bootId: 'bbbbbbbbbbbbbbbb' })
    );
    await bootServer();
    expect(await recordOf('server.previous_run_unclean')).toBeUndefined();
  });

  it('writes its stop when the process exits, so the next run finds it', async () => {
    await bootServer();
    await flushLogFile();
    events.emit('exit', 143);
    // Synchronously: nothing asynchronous finishes in an exit listener.
    expect((await readRecords()).at(-1)).toMatchObject({
      event: 'server.stopped',
      bootId: logBootId(),
      attrs: { exitCode: 143 },
    });
  });

  it.each([
    ['uncaughtExceptionMonitor', 'uncaughtException'],
    ['unhandledRejection', 'unhandledRejection'],
  ])('records an error that only %s sees', async (event, origin) => {
    await bootServer();
    events.emit(event, new Error('nobody waited for this'), origin);
    expect(await recordOf('server.uncaught')).toMatchObject({
      level: 'error',
      error: { code: 'UNCAUGHT_ERROR', message: 'nobody waited for this' },
      attrs: { origin },
    });
  });
});

describe('logRequestError (Next calls it through instrumentation.ts for a failed request)', () => {
  const failed = (digest?: unknown): Error =>
    Object.assign(new Error('could not render the review'), digest === undefined ? {} : { digest });
  const request = { path: '/session/2026-11-28T10-00-00_visaCal_7103?x=1', method: 'GET' };
  const context = {
    routePath: '/session/[id]',
    routeType: 'render',
    renderSource: 'server-rendering',
  } as const;

  it('writes one line to the log file: the route pattern, where it failed and the reference', async () => {
    configureServerLogFile();
    logRequestError(failed('2786353142'), request, context);
    await flushLogFile();

    const text = await readLog();
    expect(text).toContain(
      'server error request.failed [REQUEST_UNHANDLED]: [request] GET /session/[id] failed (render, server-rendering); reference 2786353142'
    );
    // The error itself.
    expect(text).toContain('could not render the review');
  });

  it('names the route pattern, never the address: a session id or a query stays out', async () => {
    configureServerLogFile();
    logRequestError(failed('2786353142'), request, context);
    await flushLogFile();

    const text = await readLog();
    expect(text).not.toContain('visaCal_7103');
    expect(text).not.toContain('?x=1');
  });

  it.each([
    ['no digest', failed()],
    ['a digest that is not a string', failed(42)],
    ['a thrown string', 'boom'],
  ])('leaves the reference out for %s', async (_name, error) => {
    configureServerLogFile();
    logRequestError(error, request, { routePath: '/session/[id]', routeType: 'route' });
    await flushLogFile();

    const text = await readLog();
    expect(text).toContain(
      'server error request.failed [REQUEST_UNHANDLED]: [request] GET /session/[id] failed (route)'
    );
    expect(text).not.toContain('reference');
  });
});
