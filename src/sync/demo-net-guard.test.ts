import { describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  connectTarget,
  DemoNetworkRefusedError,
  describeNetGuardReport,
  dgramSendAddress,
  installNetGuard,
  isLoopbackAddress,
  isLoopbackHost,
  demoThreadPreload,
  reportNetGuardAtExit,
  type GuardedModules,
} from './demo-net-guard.js';

/**
 * The demo's network guard (DECISIONS #129), on fake module objects: every decision it makes,
 * and that a refused attempt never reaches the function it wraps. `src/ci/demo-network.test.ts`
 * installs the real thing in real processes.
 */

interface Fakes {
  mods: GuardedModules;
  reached: string[];
  sync: jest.Mock<() => void>;
  /** What the fake resolver answers for a name (default: 127.0.0.1). */
  answers: Map<string, string>;
}

class FakeResolver {
  resolve4(): string {
    return 'resolved';
  }
}

function fakes(): Fakes {
  const reached: string[] = [];
  const answers = new Map<string, string>();
  const fn =
    (name: string) =>
    (...args: unknown[]): string => {
      reached.push(`${name} ${JSON.stringify(args)}`);
      return name;
    };
  /** A callback lookup that answers like Node's: one address, or a list with `all`. */
  const lookup = (host: unknown, ...rest: unknown[]): string => {
    reached.push(`lookup ${String(host)}`);
    const callback = rest.at(-1) as ((...a: unknown[]) => void) | undefined;
    const options = rest.length > 1 ? (rest[0] as { all?: boolean } | undefined) : undefined;
    const address = answers.get(String(host)) ?? '127.0.0.1';
    if (typeof callback === 'function') {
      if (options?.all) callback(null, [{ address, family: 4 }]);
      else callback(null, address, 4);
    }
    return 'lookup';
  };
  const sync = jest.fn<() => void>();
  const mods: GuardedModules = {
    net: { Socket: { prototype: { connect: fn('connect') } } },
    dns: {
      lookup,
      lookupService: fn('lookupService'),
      resolve4: fn('resolve4'),
      notAFunction: 1,
      Resolver: FakeResolver as unknown as { prototype: Record<string, unknown> },
      promises: {
        lookup: (host: unknown): Promise<{ address: string; family: number }> => {
          reached.push(`promises.lookup ${String(host)}`);
          return Promise.resolve({ address: answers.get(String(host)) ?? '127.0.0.1', family: 4 });
        },
        lookupService: fn('promises.lookupService'),
        resolveTxt: fn('promises.resolveTxt'),
        Resolver: class {
          resolve4(): string {
            return 'resolved';
          }
        } as unknown as { prototype: Record<string, unknown> },
      },
    },
    dgram: { Socket: { prototype: { send: fn('send'), connect: fn('dgram.connect') } } },
    workerThreads: { Worker: fn('Worker') },
    syncBuiltinESMExports: sync,
  };
  return { mods, reached, sync, answers };
}

/** Run a callback-style call and resolve with what its callback got. */
const viaCallback = (run: (cb: (...a: unknown[]) => void) => unknown): Promise<unknown[]> =>
  new Promise((resolve) => {
    run((...a: unknown[]) => resolve(a));
  });

const connect = (mods: GuardedModules, ...args: unknown[]): unknown =>
  mods.net.Socket.prototype.connect.apply({}, args);
const call = (target: Record<string, unknown>, name: string, ...args: unknown[]): unknown =>
  (target[name] as (...a: unknown[]) => unknown)(...args);

describe('isLoopbackAddress / isLoopbackHost', () => {
  it.each(['127.0.0.1', '127.1.2.3', '::1', '[::1]', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1'])(
    'treats %s as loopback',
    (host) => expect(isLoopbackAddress(host)).toBe(true)
  );

  it.each(['10.0.0.1', '192.0.2.1', '::2', '::ffff:10.0.0.1', 'localhost', 'example.com', ''])(
    'treats %s as not a loopback address',
    (host) => expect(isLoopbackAddress(host)).toBe(false)
  );

  it('accepts the name localhost as a host, in any case, and nothing else by name', () => {
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('LocalHost')).toBe(true);
    expect(isLoopbackHost('localhost.example.com')).toBe(false);
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
  });
});

describe('connectTarget', () => {
  it.each([
    [
      'an options object',
      [{ host: '10.0.0.1', port: 443 }],
      { kind: 'tcp', host: '10.0.0.1', port: '443' },
    ],
    ['options with no host', [{ port: 80 }], { kind: 'tcp', host: 'localhost', port: '80' }],
    [
      'options with an empty host',
      [{ host: '', port: '81' }],
      { kind: 'tcp', host: 'localhost', port: '81' },
    ],
    ['options with a path', [{ path: '/tmp/s.sock' }], { kind: 'path', path: '/tmp/s.sock' }],
    [
      'net.connect’s normalised array',
      [[{ host: 'x.example', port: 1 }, null]],
      { kind: 'tcp', host: 'x.example', port: '1' },
    ],
    ['a normalised array with no options', [[null]], { kind: 'tcp', host: '(unknown)', port: '' }],
    ['a port and host', [8080, '10.1.1.1'], { kind: 'tcp', host: '10.1.1.1', port: '8080' }],
    ['a port as text, no host', ['8080'], { kind: 'tcp', host: 'localhost', port: '8080' }],
    ['a socket path', ['/tmp/s.sock'], { kind: 'path', path: '/tmp/s.sock' }],
    ['nothing usable', [undefined], { kind: 'tcp', host: '(unknown)', port: '' }],
    ['a port of an odd type', [{ host: 'h', port: {} }], { kind: 'tcp', host: 'h', port: '' }],
  ])('reads %s', (_label, args, target) => {
    expect(connectTarget(args)).toEqual(target);
  });
});

describe('dgramSendAddress', () => {
  it.each([
    ['msg, port, address', ['m', 53, '8.8.8.8'], '8.8.8.8'],
    ['msg, offset, length, port, address', ['m', 0, 1, 53, '8.8.4.4'], '8.8.4.4'],
    ['msg, port (default address)', ['m', 53], undefined],
    ['a connected socket', ['m'], undefined],
  ])('reads %s', (_label, args, address) => {
    expect(dgramSendAddress(args)).toBe(address);
  });
});

describe('installNetGuard', () => {
  it('lets loopback connections and socket paths through, and reports them', () => {
    const { mods, reached } = fakes();
    const guard = installNetGuard(mods);
    expect(connect(mods, { host: '127.0.0.1', port: 4100 })).toBe('connect');
    expect(connect(mods, 3151, 'localhost')).toBe('connect');
    expect(connect(mods, '/tmp/next.sock')).toBe('connect');
    expect(reached).toHaveLength(3);
    expect(guard.report()).toEqual({
      allowed: ['127.0.0.1:4100', 'localhost:3151', '/tmp/next.sock'],
      refused: [],
    });
  });

  it.each([
    [{ host: 'api.ynab.com', port: 443 }],
    [{ host: '192.0.2.1', port: 9 }],
    [[{ host: 'example.com', port: 80 }]],
    [undefined],
  ])('refuses a connection off this machine (%j) before it is attempted', (target) => {
    const { mods, reached } = fakes();
    const guard = installNetGuard(mods);
    expect(() => connect(mods, target)).toThrow(DemoNetworkRefusedError);
    expect(reached).toEqual([]);
    expect(guard.report().refused).toHaveLength(1);
  });

  it('looks up only localhost and loopback addresses, callback and promise forms', async () => {
    const { mods, reached } = fakes();
    installNetGuard(mods);
    expect(await viaCallback((cb) => call(mods.dns, 'lookup', 'localhost', cb))).toEqual([
      null,
      '127.0.0.1',
      4,
    ]);
    await expect(call(mods.dns.promises!, 'lookup', '127.0.0.1')).resolves.toEqual({
      address: '127.0.0.1',
      family: 4,
    });
    expect(() => call(mods.dns, 'lookup', 'api.ynab.com')).toThrow(/DNS lookup of api\.ynab\.com/);
    expect(() => call(mods.dns.promises!, 'lookup', 'example.com')).toThrow(
      DemoNetworkRefusedError
    );
    expect(() => call(mods.dns, 'lookup', 42)).toThrow(/not a name/);
    expect(reached).toHaveLength(2);
  });

  it('refuses a lookup of localhost that answers an address off this machine', async () => {
    const { mods, answers } = fakes();
    const guard = installNetGuard(mods);
    answers.set('localhost', '192.0.2.1');
    const [err] = await viaCallback((cb) => call(mods.dns, 'lookup', 'localhost', cb));
    expect(err).toBeInstanceOf(DemoNetworkRefusedError);
    const [allErr] = await viaCallback((cb) =>
      call(mods.dns, 'lookup', 'localhost', { all: true }, cb)
    );
    expect(allErr).toBeInstanceOf(DemoNetworkRefusedError);
    await expect(call(mods.dns.promises!, 'lookup', 'localhost')).rejects.toThrow(
      /answering 192\.0\.2\.1/
    );
    expect(guard.report().refused).toHaveLength(3);
  });

  it('passes a failed lookup through as it is', async () => {
    const { mods } = fakes();
    const failing = (_h: unknown, cb: (e: Error) => void): void => cb(new Error('ENOTFOUND'));
    mods.dns.lookup = failing;
    installNetGuard(mods);
    const [err] = await viaCallback((cb) => call(mods.dns, 'lookup', 'localhost', cb));
    expect(err).toEqual(new Error('ENOTFOUND'));
  });

  it('checks what a connection’s own lookup answers, and refuses an address off this machine', async () => {
    const { mods } = fakes();
    const guard = installNetGuard(mods);
    const options: Record<string, unknown> = {
      host: 'localhost',
      port: 9,
      lookup: (_h: unknown, _o: unknown, cb: (...a: unknown[]) => void) => cb(null, '192.0.2.1', 4),
    };
    connect(mods, options);
    const [err] = await viaCallback((cb) =>
      (options.lookup as (...a: unknown[]) => unknown)('localhost', {}, cb)
    );
    expect(err).toBeInstanceOf(DemoNetworkRefusedError);
    expect(guard.report().refused).toEqual([
      'a connection lookup of localhost answering 192.0.2.1',
    ]);

    const loopback: Record<string, unknown> = {
      host: 'localhost',
      port: 9,
      lookup: (_h: unknown, _o: unknown, cb: (...a: unknown[]) => void) =>
        cb(null, [{ address: '127.0.0.1', family: 4 }]),
    };
    connect(mods, [loopback, null]);
    expect(
      await viaCallback((cb) =>
        (loopback.lookup as (...a: unknown[]) => unknown)('localhost', {}, cb)
      )
    ).toEqual([null, [{ address: '127.0.0.1', family: 4 }], undefined]);
  });

  it('refuses lookupService, and every resolver on a Resolver, callback and promise', () => {
    const { mods, reached } = fakes();
    installNetGuard(mods);
    expect(() => call(mods.dns, 'lookupService', '127.0.0.1', 22)).toThrow(/lookupService/);
    expect(() => call(mods.dns.promises!, 'lookupService', '192.0.2.1', 80)).toThrow(
      /lookupService/
    );
    const Resolver = mods.dns.Resolver as unknown as new () => { resolve4(h: string): unknown };
    expect(() => new Resolver().resolve4('example.com')).toThrow(/Resolver resolve4/);
    const PromiseResolver = mods.dns.promises!.Resolver as unknown as new () => {
      resolve4(h: string): unknown;
    };
    expect(() => new PromiseResolver().resolve4('example.com')).toThrow(DemoNetworkRefusedError);
    expect(reached).toEqual([]);
  });

  describe('worker threads', () => {
    /** A stand-in for `worker_threads.Worker` that records what each thread was started with. */
    class FakeWorker {
      static started: Array<{ filename: unknown; options: Record<string, unknown> | undefined }> =
        [];
      constructor(filename: unknown, options?: Record<string, unknown>) {
        FakeWorker.started.push({ filename, options });
      }
    }
    type WorkerCtor = new (filename: unknown, options?: Record<string, unknown>) => unknown;
    const PRELOAD = ['--import', 'file:///tsx/loader.mjs', '--import', 'file:///thread-guard.ts'];
    const guarded = (threadPreload?: string[]): WorkerCtor => {
      FakeWorker.started = [];
      const { mods } = fakes();
      mods.workerThreads = { Worker: FakeWorker };
      mods.execArgv = ['--import', 'tsx', '--max-old-space-size=64'];
      installNetGuard(mods, threadPreload ? { threadPreload } : {});
      return mods.workerThreads.Worker as WorkerCtor;
    };

    it('starts a thread from a file with the guard preloaded ahead of its own flags', () => {
      const Worker = guarded(PRELOAD);
      const thread = new Worker('/x/esbuild/lib/main.js', { execArgv: [], workerData: 1 });
      expect(FakeWorker.started).toEqual([
        { filename: '/x/esbuild/lib/main.js', options: { execArgv: PRELOAD, workerData: 1 } },
      ]);
      expect(thread).toBeInstanceOf(FakeWorker);
      expect(thread).toBeInstanceOf(Worker); // `instanceof Worker` still holds for callers
    });

    it("gives a thread that names no flags the process's own, after the guard's", () => {
      const Worker = guarded(PRELOAD);
      new Worker(new URL('file:///x/thread.mjs'));
      expect(FakeWorker.started[0]?.options?.execArgv).toEqual([
        ...PRELOAD,
        '--import',
        'tsx',
        '--max-old-space-size=64',
      ]);
    });

    it('refuses an eval thread, in which Node runs no preload', () => {
      const Worker = guarded(PRELOAD);
      expect(() => new Worker('process.exit(0)', { eval: true })).toThrow(DemoNetworkRefusedError);
      expect(FakeWorker.started).toEqual([]);
    });

    it('refuses every thread in a process that has no preload to give it', () => {
      const Worker = guarded();
      expect(() => new Worker('/x/thread.mjs')).toThrow(/worker thread/);
      expect(FakeWorker.started).toEqual([]);
    });
  });

  it('refuses every network resolver, whatever the name', () => {
    const { mods, reached } = fakes();
    installNetGuard(mods);
    expect(() => call(mods.dns, 'resolve4', 'localhost')).toThrow(/DNS resolve4 of localhost/);
    expect(() => call(mods.dns.promises!, 'resolveTxt', 5)).toThrow(/not a name/);
    expect(reached).toEqual([]);
    expect(mods.dns.notAFunction).toBe(1);
  });

  it('sends datagrams only to loopback', () => {
    const { mods, reached } = fakes();
    installNetGuard(mods);
    const proto = mods.dgram.Socket.prototype;
    expect(proto.send.call({}, 'm', 53)).toBe('send');
    expect(proto.send.call({}, 'm', 53, '127.0.0.1')).toBe('send');
    expect(() => proto.send.call({}, 'm', 53, '8.8.8.8')).toThrow(/datagram to 8\.8\.8\.8/);
    expect(proto.connect.call({}, 53)).toBe('dgram.connect');
    expect(() => proto.connect.call({}, 53, '8.8.8.8')).toThrow(/UDP connection to 8\.8\.8\.8/);
    expect(reached).toHaveLength(3);
  });

  it('updates the ESM named exports, and installs once per module set', () => {
    const { mods, sync } = fakes();
    const first = installNetGuard(mods);
    const wrapped = mods.net.Socket.prototype.connect;
    const second = installNetGuard(mods);
    expect(second).toBe(first);
    expect(mods.net.Socket.prototype.connect).toBe(wrapped);
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('works without a promises namespace or a sync function', () => {
    const { mods } = fakes();
    delete mods.dns.promises;
    delete mods.syncBuiltinESMExports;
    const guard = installNetGuard(mods);
    expect(() => call(mods.dns, 'lookup', 'example.com')).toThrow(DemoNetworkRefusedError);
    expect(guard.report().refused).toHaveLength(1);
  });
});

describe('describeNetGuardReport', () => {
  it('says how many loopback connections, to where, and that none were refused', () => {
    expect(
      describeNetGuardReport('worker', {
        allowed: ['127.0.0.1:4100', '127.0.0.1:4100'],
        refused: [],
      })
    ).toBe('[demo-net-guard] worker: 2 loopback connection(s) (127.0.0.1:4100), 0 refused');
  });

  it('lists what was refused', () => {
    expect(describeNetGuardReport('server', { allowed: [], refused: ['a', 'b'] })).toBe(
      '[demo-net-guard] server: 0 loopback connection(s) (none), 2 refused: a; b'
    );
  });
});

describe('reportNetGuardAtExit', () => {
  const guard = {
    report: () => ({ allowed: ['127.0.0.1:4100'], refused: ['a connection to api.ynab.com:443'] }),
  };

  it('hands the sink the summary line and the refused count', () => {
    const sink = jest.fn<(line: string, refused: number) => void>();
    reportNetGuardAtExit('server', guard, sink);
    expect(sink).toHaveBeenCalledWith(
      '[demo-net-guard] server: 1 loopback connection(s) (127.0.0.1:4100), 1 refused: a connection to api.ynab.com:443',
      1
    );
  });

  it('swallows a sink that throws: the process is exiting', () => {
    expect(() =>
      reportNetGuardAtExit('server', guard, () => {
        throw new Error('EBADF');
      })
    ).not.toThrow();
  });
});

describe('demoThreadPreload', () => {
  it("names tsx's loader, then the thread guard, both files of this checkout", () => {
    const flags = demoThreadPreload(process.cwd());
    expect(flags.filter((_, i) => i % 2 === 0)).toEqual(['--import', '--import']);
    const files = flags.filter((_, i) => i % 2 === 1).map((url) => fileURLToPath(url));
    expect(files).toEqual([
      path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'loader.mjs'),
      path.join(process.cwd(), 'scripts', 'demo-thread-guard.ts'),
    ]);
    expect(files.every((f) => fs.existsSync(f))).toBe(true);
  });
});
