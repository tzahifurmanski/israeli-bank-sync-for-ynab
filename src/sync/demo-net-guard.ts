/**
 * demo-net-guard.ts — in demo mode, nothing connects off this machine (DECISIONS #129).
 *
 * The stand-ins replace the two outside systems; this guard is the BACKSTOP that refuses a code
 * path the demo missed. It is not a sandbox: it lives inside the three demo processes that install
 * it first thing (the launcher, the web server's boot hook `web/src/instrumentation.ts`, and the
 * sync worker `scripts/sync-cli.ts`), and covers what those processes do through Node's own
 * modules. A child process they start (`npm run build` on a first run, `ps`, `open`) is not
 * guarded, and neither is anything that reached a module before the guard was installed. What it
 * wraps, deciding on the ADDRESS a connection would reach, never just the name it was given:
 *
 *   - every TCP or TLS client connection (`net.Socket.prototype.connect`, which `net.connect`,
 *     `http`, `https`, `tls` and `fetch` all end in): a loopback address, or a name whose lookup
 *     answers only loopback addresses (the default lookup and a caller's own `lookup` alike), or
 *     a local socket path; any other name is refused before a lookup or a packet;
 *   - DNS: `dns.lookup` (and its promise form) only for `localhost` and loopback addresses, and
 *     only when every address it answers is loopback; every network resolver (`resolve*`,
 *     `reverse`, the same on `dns.Resolver` and `dns.promises.Resolver`) and `lookupService`
 *     are refused outright;
 *   - UDP (`dgram.Socket.prototype.send` / `connect`): loopback only;
 *   - worker threads, which load their own, unguarded `net`: in a process that hands the guard a
 *     `threadPreload` (the launcher and the worker, which run under tsx: `demoThreadPreload`), a
 *     thread started from a file gets tsx's loader and `scripts/demo-thread-guard.ts` as
 *     `--import` preloads ahead of its own flags, so the same guard (this wrapper included) is
 *     installed in it before its first line. esbuild starts one this way for a transform tsx
 *     makes after the guard is in (a module only the demo path imports, on a partly warm
 *     transform cache). An `eval` thread is refused, because Node runs no preload in it. A
 *     process without a preload (the server: a production build, no runtime transforms) refuses
 *     every thread. A thread started BEFORE the guard (esbuild's, for the very first transform
 *     on a cold cache) is not covered: like any module reached before the guard, it is outside
 *     it, and it runs esbuild's own code, which spawns the esbuild binary (a child process).
 *
 * A refused attempt throws an error that says so, and is counted; `report()` gives the counts,
 * and the process writes them to stderr when it exits, so a demo run shows its own evidence.
 *
 * The module objects are injected, so the decisions are unit-tested on fakes in-process, and
 * `src/ci/demo-network.test.ts` runs the real install in real processes.
 */
import { isIP } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** What a guarded process saw: connections and lookups allowed, and attempts refused. */
export interface NetGuardReport {
  /** `host:port` (or `path`) per allowed connection, in order. */
  allowed: string[];
  /** One line per refused attempt. */
  refused: string[];
}

/** True for a loopback IP literal (127.0.0.0/8, ::1, ::ffff:127.x.x.x). Names are not addresses. */
export function isLoopbackAddress(host: string): boolean {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const kind = isIP(bare);
  if (kind === 4) return bare.startsWith('127.');
  if (kind === 6) {
    const lower = bare.toLowerCase();
    if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    return mapped !== null && (mapped[1] ?? '').startsWith('127.');
  }
  return false;
}

/** A host a demo process may reach: a loopback literal, or the name `localhost`. */
export function isLoopbackHost(host: string): boolean {
  return host.toLowerCase() === 'localhost' || isLoopbackAddress(host);
}

type ConnectTarget = { kind: 'path'; path: string } | { kind: 'tcp'; host: string; port: string };

function objectTarget(options: Record<string, unknown>): ConnectTarget {
  if (typeof options.path === 'string') return { kind: 'path', path: options.path };
  const host = typeof options.host === 'string' && options.host !== '' ? options.host : 'localhost';
  const port =
    typeof options.port === 'number' || typeof options.port === 'string'
      ? String(options.port)
      : '';
  return { kind: 'tcp', host, port };
}

/**
 * Where a `Socket.prototype.connect(...)` call is headed. Covers its three public forms
 * (`connect(options)`, `connect(path)`, `connect(port[, host])`) and the normalised array
 * `net.connect` passes (`[options, callback]`). An unknown shape is treated as a TCP connection to
 * an unknown host, so it is refused rather than let through.
 */
export function connectTarget(args: readonly unknown[]): ConnectTarget {
  const first = args[0];
  if (Array.isArray(first)) {
    const options: unknown = (first as unknown[])[0];
    return options !== null && typeof options === 'object'
      ? objectTarget(options as Record<string, unknown>)
      : { kind: 'tcp', host: '(unknown)', port: '' };
  }
  if (first !== null && typeof first === 'object') {
    return objectTarget(first as Record<string, unknown>);
  }
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    const host = typeof args[1] === 'string' && args[1] !== '' ? args[1] : 'localhost';
    return { kind: 'tcp', host, port: String(first) };
  }
  if (typeof first === 'string') return { kind: 'path', path: first };
  return { kind: 'tcp', host: '(unknown)', port: '' };
}

/** The options object of a `connect(...)` call (either form), when it has one. */
export function connectOptions(args: readonly unknown[]): Record<string, unknown> | undefined {
  const first: unknown = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
  return first !== null && typeof first === 'object'
    ? (first as Record<string, unknown>)
    : undefined;
}

/**
 * The address a `dgram` `send(...)` goes to, or `undefined` when it names none (a connected
 * socket, or a port with the default address, which is loopback). Forms:
 * `send(msg[, offset, length][, port][, address][, cb])`.
 */
export function dgramSendAddress(args: readonly unknown[]): string | undefined {
  const offsetForm = typeof args[1] === 'number' && typeof args[2] === 'number';
  const address = offsetForm && typeof args[3] === 'number' ? args[4] : args[2];
  return typeof address === 'string' ? address : undefined;
}

/** A `Resolver` class as far as the guard is concerned: its prototype's methods. */
interface ResolverLike {
  prototype: Record<string, unknown>;
}

/** The structural slices of `node:net`, `node:dns`, `node:dgram` and `node:worker_threads` the guard patches. */
export interface GuardedModules {
  net: { Socket: { prototype: { connect: (...args: unknown[]) => unknown } } };
  dns: Record<string, unknown> & {
    promises?: Record<string, unknown> & { Resolver?: ResolverLike };
    Resolver?: ResolverLike;
  };
  /** `node:worker_threads`, whose `Worker` the guard replaces (see the header). */
  workerThreads?: Record<string, unknown>;
  /** The process's own flags (`process.execArgv`), which a thread that names none inherits. */
  execArgv?: readonly string[];
  dgram: {
    Socket: {
      prototype: {
        send: (...args: unknown[]) => unknown;
        connect: (...args: unknown[]) => unknown;
      };
    };
  };
  /** `module.syncBuiltinESMExports`, so `import { lookup } from 'node:dns'` sees the patch. */
  syncBuiltinESMExports?: () => void;
}

/** DNS functions that query the network whatever the name: always refused in demo mode. */
const RESOLVERS = [
  'resolve',
  'resolve4',
  'resolve6',
  'resolveAny',
  'resolveCaa',
  'resolveCname',
  'resolveMx',
  'resolveNaptr',
  'resolveNs',
  'resolvePtr',
  'resolveSoa',
  'resolveSrv',
  'resolveTlsa',
  'resolveTxt',
  'reverse',
] as const;

export interface NetGuard {
  report(): NetGuardReport;
}

/** Thrown for every refused attempt. */
export class DemoNetworkRefusedError extends Error {
  constructor(what: string) {
    super(`demo mode: refused ${what} (a demo process never leaves this machine)`);
    this.name = 'DemoNetworkRefusedError';
  }
}

/** Where an installed guard is remembered: on the socket prototype it wrapped, so per process. */
const INSTALLED = Symbol.for('ibs.demo-net-guard');

export interface NetGuardOptions {
  /**
   * The `--import` flags that install this guard in a new worker thread before its own code
   * (`demoThreadPreload`). Without them every worker thread is refused.
   */
  threadPreload?: readonly string[];
}

/**
 * The preload a demo process under tsx gives its worker threads: tsx's loader (the same file the
 * server starts the worker with, `workerCommand`), then `scripts/demo-thread-guard.ts`, which
 * installs this guard in the thread. Both from `checkoutRoot`, the checkout the code runs from.
 */
export function demoThreadPreload(checkoutRoot: string): string[] {
  const url = (...parts: string[]): string => pathToFileURL(path.join(checkoutRoot, ...parts)).href;
  return [
    '--import',
    url('node_modules', 'tsx', 'dist', 'loader.mjs'),
    '--import',
    url('scripts', 'demo-thread-guard.ts'),
  ];
}

type WorkerConstructor = {
  new (filename: unknown, options?: Record<string, unknown>): unknown;
  prototype: object;
};

/**
 * Patch `mods` so they refuse every off-machine connection, lookup and datagram. Idempotent per
 * module set (remembered on the socket prototype, which every caller of one process shares):
 * installing twice keeps one wrapper and one report.
 */
export function installNetGuard(mods: GuardedModules, options: NetGuardOptions = {}): NetGuard {
  const marked = mods.net.Socket.prototype as GuardedModules['net']['Socket']['prototype'] & {
    [INSTALLED]?: NetGuard;
  };
  const existing = marked[INSTALLED];
  if (existing) return existing;

  const allowed: string[] = [];
  const refused: string[] = [];
  const refuse = (what: string): never => {
    refused.push(what);
    throw new DemoNetworkRefusedError(what);
  };

  /** Each address a lookup answered: one string, or `{ address }`s when it was asked for all. */
  const answered = (address: unknown): unknown[] =>
    Array.isArray(address)
      ? (address as unknown[]).map((a): unknown =>
          a !== null && typeof a === 'object' ? (a as { address?: unknown }).address : a
        )
      : [address];
  /** A lookup answer off this machine, if any. */
  const offMachine = (address: unknown): string | undefined => {
    const bad = answered(address).find((a) => typeof a !== 'string' || !isLoopbackAddress(a));
    if (bad === undefined) return undefined;
    return typeof bad === 'string' ? bad : JSON.stringify(bad);
  };
  /**
   * `lookup(host, [options], callback)` with its answer checked: an address off this machine is
   * refused through the callback (net then fails the connection) before anything connects.
   */
  const checkedLookup = (original: (...a: unknown[]) => unknown, name: string) =>
    function checked(this: unknown, ...args: unknown[]): unknown {
      const host = args[0];
      const callback = args[args.length - 1];
      if (typeof callback === 'function') {
        args[args.length - 1] = (err: unknown, address: unknown, family: unknown): unknown => {
          const bad = err ? undefined : offMachine(address);
          if (bad === undefined)
            return (callback as (...a: unknown[]) => unknown)(err, address, family);
          const what = `${name} of ${String(host)} answering ${bad}`;
          refused.push(what);
          return (callback as (...a: unknown[]) => unknown)(new DemoNetworkRefusedError(what));
        };
      }
      return original.apply(this, args);
    };

  const socketProto = mods.net.Socket.prototype;
  const connect = socketProto.connect;
  socketProto.connect = function guardedConnect(this: unknown, ...args: unknown[]): unknown {
    const target = connectTarget(args);
    if (target.kind === 'path') {
      allowed.push(target.path);
    } else if (isLoopbackHost(target.host)) {
      allowed.push(`${target.host}:${target.port}`);
      // A caller's own `lookup` decides where a NAME goes: check what it answers too. (The
      // default lookup is `dns.lookup`, checked below.)
      const options = connectOptions(args);
      if (options && typeof options.lookup === 'function') {
        options.lookup = checkedLookup(
          options.lookup as (...a: unknown[]) => unknown,
          'a connection lookup'
        );
      }
    } else {
      refuse(`a connection to ${target.host}:${target.port}`);
    }
    return connect.apply(this, args);
  };

  const guardLookup = (original: unknown, name: string, promiseForm: boolean): unknown => {
    if (typeof original !== 'function') return original;
    const call = original as (...a: unknown[]) => unknown;
    const checked = checkedLookup(call, `a DNS ${name}`);
    return function guardedLookup(this: unknown, ...args: unknown[]): unknown {
      const host = args[0];
      if (typeof host !== 'string' || !isLoopbackHost(host)) {
        refuse(`a DNS ${name} of ${typeof host === 'string' ? host : '(not a name)'}`);
      }
      if (!promiseForm) return checked.apply(this, args);
      // `dns.promises.lookup` answers `{ address, family }`, or a list of them with `all`.
      return Promise.resolve(call.apply(this, args)).then((result) => {
        const address = Array.isArray(result)
          ? result
          : (result as { address?: unknown } | null)?.address;
        const bad = offMachine(address);
        if (bad !== undefined) refuse(`a DNS ${name} of ${String(host)} answering ${bad}`);
        return result;
      });
    };
  };
  const refuseAlways = (original: unknown, name: string): unknown => {
    if (typeof original !== 'function') return original;
    return function refusedDns(...args: unknown[]): unknown {
      return refuse(`a DNS ${name} of ${typeof args[0] === 'string' ? args[0] : '(not a name)'}`);
    };
  };
  for (const target of [mods.dns, mods.dns.promises]) {
    if (!target) continue;
    target.lookup = guardLookup(target.lookup, 'lookup', target === mods.dns.promises);
    target.lookupService = refuseAlways(target.lookupService, 'lookupService');
    for (const name of RESOLVERS) target[name] = refuseAlways(target[name], name);
    const resolverProto = target.Resolver?.prototype;
    if (resolverProto) {
      for (const name of RESOLVERS) {
        resolverProto[name] = refuseAlways(resolverProto[name], `Resolver ${name}`);
      }
    }
  }

  if (mods.workerThreads && typeof mods.workerThreads.Worker === 'function') {
    const Original = mods.workerThreads.Worker as WorkerConstructor;
    const preload = options.threadPreload;
    const inherited = mods.execArgv ?? [];
    const GuardedWorker = function GuardedWorker(
      filename: unknown,
      workerOptions?: Record<string, unknown>
    ): unknown {
      if (preload === undefined) {
        return refuse('a worker thread (this process cannot load the guard into one)');
      }
      if (workerOptions?.eval === true) {
        return refuse('an eval worker thread (Node runs no preload in it)');
      }
      const own = Array.isArray(workerOptions?.execArgv)
        ? (workerOptions.execArgv as string[])
        : inherited;
      return new Original(filename, { ...workerOptions, execArgv: [...preload, ...own] });
    } as unknown as WorkerConstructor;
    GuardedWorker.prototype = Original.prototype; // `instanceof Worker` still holds
    mods.workerThreads.Worker = GuardedWorker;
  }

  const dgramProto = mods.dgram.Socket.prototype;
  const send = dgramProto.send;
  dgramProto.send = function guardedSend(this: unknown, ...args: unknown[]): unknown {
    const address = dgramSendAddress(args);
    if (address !== undefined && !isLoopbackHost(address)) refuse(`a datagram to ${address}`);
    return send.apply(this, args);
  };
  const dgramConnect = dgramProto.connect;
  dgramProto.connect = function guardedDgramConnect(this: unknown, ...args: unknown[]): unknown {
    const address = typeof args[1] === 'string' ? args[1] : 'localhost';
    if (!isLoopbackHost(address)) refuse(`a UDP connection to ${address}`);
    return dgramConnect.apply(this, args);
  };

  mods.syncBuiltinESMExports?.();

  const guard: NetGuard = {
    report: () => ({ allowed: [...allowed], refused: [...refused] }),
  };
  marked[INSTALLED] = guard;
  return guard;
}

function installedGuard(mods: GuardedModules): NetGuard | undefined {
  return (mods.net.Socket.prototype as { [INSTALLED]?: NetGuard })[INSTALLED];
}

/** The one-line summary a demo process writes to stderr as it exits. */
export function describeNetGuardReport(processName: string, report: NetGuardReport): string {
  const hosts = [...new Set(report.allowed)].sort().join(', ') || 'none';
  return (
    `[demo-net-guard] ${processName}: ${report.allowed.length} loopback connection(s) ` +
    `(${hosts}), ${report.refused.length} refused` +
    (report.refused.length > 0 ? `: ${report.refused.join('; ')}` : '')
  );
}

/** Where a process's guard report goes as it exits: the summary line, and how many were refused. */
export type NetGuardReportSink = (line: string, refused: number) => void;

/** The exit listener's body: the summary to `sink`, which may not throw into an exiting process. */
export function reportNetGuardAtExit(
  processName: string,
  guard: Pick<NetGuard, 'report'>,
  sink: NetGuardReportSink
): void {
  try {
    const report = guard.report();
    sink(describeNetGuardReport(processName, report), report.refused.length);
  } catch {
    // silent-ok: stderr (or the log) already gone: nothing to report to
  }
}

/**
 * Install the guard on this process's own `node:net`, `node:dns` and `node:dgram`, and report
 * when the process exits. By default the report is a synchronous write to stderr (an exiting
 * process drops a pending write to a pipe): the launcher and the worker, whose stderr the server
 * reads into its log. The server passes its own `report`, the log writer's exit path
 * (`demo-boot.ts`). Each demo process calls this once, first; a second call is a no-op, and the
 * first call's `report` is the one used.
 */
export async function installDemoNetGuardInProcess(
  processName: string,
  options: { report?: NetGuardReportSink } & NetGuardOptions = {}
): Promise<NetGuard> {
  const [net, dns, dgram, workerThreads, nodeModule, fs] = await Promise.all([
    import('node:net'),
    import('node:dns'),
    import('node:dgram'),
    import('node:worker_threads'),
    import('node:module'),
    import('node:fs'),
  ]);
  const mods = {
    net: net.default,
    dns: dns.default,
    dgram: dgram.default,
    workerThreads: workerThreads.default,
    execArgv: process.execArgv,
    syncBuiltinESMExports: nodeModule.syncBuiltinESMExports,
  } as unknown as GuardedModules;
  const before = installedGuard(mods);
  const guard = installNetGuard(
    mods,
    options.threadPreload !== undefined ? { threadPreload: options.threadPreload } : {}
  );
  if (before === undefined) {
    const toStderr: NetGuardReportSink = (line) => void fs.writeSync(2, `${line}\n`);
    const sink = options.report ?? toStderr;
    process.on('exit', () => reportNetGuardAtExit(processName, guard, sink));
  }
  return guard;
}
