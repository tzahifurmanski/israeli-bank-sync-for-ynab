// @vitest-environment node
/**
 * The boot sequence (`bootServer`, called by `src/instrumentation.ts`): the log file first, then
 * the one credential load, then a background prune — and nothing in it can stop the server from
 * booting (DECISIONS #125). Credentials and the session store are mocked; the log file is real.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { configureLogFile, flushLogFile } from '@sync/log-file';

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

import { bootServer, configureServerLogFile, logRequestError } from './server-boot';

const logFile = (): string => path.join(mocks.root, 'data', 'logs', 'ynab-sync.log');

beforeEach(async () => {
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

    const text = await readFile(logFile(), 'utf-8');
    const lines = text.split('\n').filter(Boolean);
    expect(lines[0]).toContain('server info: [server] starting');
    expect(lines[1]).toContain('server info: [credentials] loaded OK (2 bank item(s))');
    expect((await stat(path.dirname(logFile()))).mode & 0o777).toBe(0o700);
    expect(mocks.scheduleSessionPrune).toHaveBeenCalledWith('boot');
  });

  it('logs a failed credential load and still finishes the boot', async () => {
    mocks.loadCredentials.mockResolvedValue({ status: 'error', errorMessage: 'op is locked' });
    await expect(bootServer()).resolves.toBeUndefined();
    await flushLogFile();
    expect(await readFile(logFile(), 'utf-8')).toContain(
      'server error: [credentials] failed to load: op is locked'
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
    const lines = (await readFile(logFile(), 'utf-8')).split('\n').filter(Boolean);
    expect(lines[0]).toContain('server info: [server] starting');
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

    const text = await readFile(logFile(), 'utf-8');
    expect(text).toContain(
      'server error: [request] GET /session/[id] failed (render, server-rendering); reference 2786353142'
    );
    // The error itself, as every logServer line carries it.
    expect(text).toContain('could not render the review');
  });

  it('names the route pattern, never the address: a session id or a query stays out', async () => {
    configureServerLogFile();
    logRequestError(failed('2786353142'), request, context);
    await flushLogFile();

    const text = await readFile(logFile(), 'utf-8');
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

    const text = await readFile(logFile(), 'utf-8');
    expect(text).toContain('server error: [request] GET /session/[id] failed (route)');
    expect(text).not.toContain('reference');
  });
});
