import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { isIP } from 'node:net';

/**
 * `installDemoNetGuardInProcess` (DECISIONS #129) wires the guard to this process's own
 * `node:net`, `node:dns` and `node:dgram` and writes its report as the process exits. Here those
 * builtins are stand-ins (patching the real ones would change the test runner itself);
 * `src/ci/demo-network.test.ts` installs the real thing in real processes.
 */

const reached: string[] = [];
const recorder =
  (name: string) =>
  (...args: unknown[]): string => {
    reached.push(`${name} ${JSON.stringify(args)}`);
    return name;
  };
const net = { Socket: { prototype: { connect: recorder('connect') } } };
const dns = { lookup: recorder('lookup'), promises: { lookup: recorder('promises.lookup') } };
const dgram = { Socket: { prototype: { send: recorder('send'), connect: recorder('dgram') } } };
/** A stand-in `Worker` that records the flags each thread was started with. */
class FakeWorker {
  static started: unknown[] = [];
  constructor(filename: unknown, options?: { execArgv?: unknown }) {
    FakeWorker.started.push([filename, options?.execArgv]);
  }
}
const workerThreads: { Worker: unknown } = { Worker: FakeWorker };
const syncBuiltinESMExports = jest.fn();
const writeSync = jest.fn<(fd: number, text: string) => number>(() => 0);

jest.unstable_mockModule('node:net', () => ({ default: net, isIP }));
jest.unstable_mockModule('node:dns', () => ({ default: dns }));
jest.unstable_mockModule('node:dgram', () => ({ default: dgram }));
jest.unstable_mockModule('node:worker_threads', () => ({ default: workerThreads }));
jest.unstable_mockModule('node:module', () => ({ syncBuiltinESMExports }));
jest.unstable_mockModule('node:fs', () => ({ writeSync }));

let installDemoNetGuardInProcess: typeof import('./demo-net-guard.js').installDemoNetGuardInProcess;

beforeAll(async () => {
  ({ installDemoNetGuardInProcess } = await import('./demo-net-guard.js'));
});

describe('installDemoNetGuardInProcess', () => {
  const exitHandlers: Array<() => void> = [];
  const on = jest.spyOn(process, 'on').mockImplementation(((event: string, handler: () => void) => {
    if (event === 'exit') exitHandlers.push(handler);
    return process;
  }) as typeof process.on);

  afterEach(() => {
    reached.length = 0;
  });

  it('guards this process’s builtins and reports at exit, once however often it is called', async () => {
    const preload = ['--import', 'file:///tsx/loader.mjs', '--import', 'file:///thread-guard.ts'];
    const guard = await installDemoNetGuardInProcess('worker', { threadPreload: preload });
    const again = await installDemoNetGuardInProcess('worker');
    expect(again).toBe(guard);
    expect(syncBuiltinESMExports).toHaveBeenCalledTimes(1);
    expect(exitHandlers).toHaveLength(1);

    net.Socket.prototype.connect.call({}, { host: '127.0.0.1', port: 4100 });
    expect(() =>
      net.Socket.prototype.connect.call({}, { host: 'api.ynab.com', port: 443 })
    ).toThrow(/refused a connection to api\.ynab\.com:443/);
    expect(reached).toHaveLength(1);
    const Worker = workerThreads.Worker as new (f: string, o?: { execArgv?: string[] }) => unknown;
    new Worker('/esbuild/lib/main.js', { execArgv: [] });
    expect(FakeWorker.started).toEqual([['/esbuild/lib/main.js', preload]]);
    expect(() => new Worker('x', { eval: true } as never)).toThrow(/eval worker thread/);

    exitHandlers[0]?.();
    expect(writeSync).toHaveBeenCalledWith(
      2,
      expect.stringMatching(/^\[demo-net-guard\] worker: 1 loopback connection\(s\).*2 refused/)
    );
  });

  it('swallows a failed report write: stderr may already be gone', () => {
    writeSync.mockImplementationOnce(() => {
      throw new Error('EBADF');
    });
    expect(() => exitHandlers[0]?.()).not.toThrow();
    on.mockRestore();
  });
});
