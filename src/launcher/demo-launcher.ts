/**
 * `npm run demo`'s lifecycle (DECISIONS #129), with every outside effect injected so it runs for
 * real in `scripts/demo.ts` and against a stand-in server in `src/ci/demo-launcher.test.ts`.
 *
 *   0. Check `--root-parent` (inside the OS temp directory, outside the checkout) before
 *      anything is built, started or written.
 *   1. Install the network guard on the launcher itself.
 *   2. The build: use the app's existing build; build only when there is none, or on `--build`
 *      (refused while a server from this checkout seems to run on it); refuse a build without
 *      demo support (`decideDemoBuild`).
 *   3. Pick the port: `--port`, else 3151, else a free one. Never 3141, the app's.
 *   4. Start the stand-in YNAB on 127.0.0.1, then create the temporary project root (it records
 *      the stand-in's address).
 *   5. Start `next start -H 127.0.0.1` with the demo environment (`demoServerEnv`), forward
 *      SIGINT/SIGTERM to it (`forwardSignalsAndExit`, DECISIONS #83), and wait until it answers
 *      as a demo server (`demo: true`); a server that answers otherwise is stopped at once.
 *   6. Open the browser (or print the address).
 *   7. When the server exits: wait for every process it started (the sync workers, tracked from
 *      `ps` while it ran, and listed once more at a forwarded signal before the server gets it:
 *      a worker writes to the root as it stops), close the stand-in, remove the root it created
 *      (unless `--keep`), and exit with the server's code. When the server stopped on its own
 *      (a worker it started after the last listing may have been missed), or a worker outlived
 *      the wait, the launcher watches the root's path for a few seconds and removes it again if
 *      a late write made it again.
 */
import { DEMO_YNAB_TOKEN } from '../sync/demo-mode.js';
import { israelYmd } from '../sync/calendar.js';
import type { NetGuard } from '../sync/demo-net-guard.js';
import { createDemoYnabModel } from '../demo/demo-ynab.js';
import { startYnabStandIn } from '../demo/ynab-stand-in.js';
import {
  assertDemoRootParent,
  createDemoRoot,
  removeDemoRoot,
  removeRecreatedDemoRoot,
} from '../demo/demo-root.js';
import { APP_PORT, DEFAULT_DEMO_PORT, DEMO_USAGE, parseDemoArgs } from './demo-args.js';
import {
  decideDemoBuild,
  demoBuildEnv,
  demoServerEnv,
  descendantPids,
  type ProcessRow,
} from './demo-plan.js';
import { forwardSignalsAndExit, type ServerChild } from './forward-signals.js';
import type { PortState } from './probe.js';

export interface DemoServerProcess extends ServerChild {
  pid?: number | undefined;
}

export interface DemoLauncherDeps {
  argv: readonly string[];
  /** The checkout the demo runs from: its temporary root may not be created inside it. */
  checkoutRoot: string;
  env: Readonly<Record<string, string | undefined>>;
  out(line: string): void;
  err(line: string): void;
  installNetGuard(): Promise<NetGuard>;
  build: {
    buildIdMtimeMs(): number | null;
    newestSourceMtimeMs(): number;
    hasDemoSupport(): boolean;
    /** What answers on `port` (`/api/credentials/status`), for `--build`. */
    probe(port: number): Promise<PortState>;
    /** Run the web build; throws when it fails. */
    run(env: Record<string, string>): void;
  };
  isPortFree(port: number): Promise<boolean>;
  freePort(): Promise<number>;
  startServer(port: number, env: Record<string, string>): DemoServerProcess;
  /** The JSON `GET /api/credentials/status` answers on `port`, or `undefined` when nothing does. */
  serverStatus(port: number): Promise<unknown>;
  openBrowser(url: string): void;
  /** Every process on the machine (`ps`), asynchronously: this process serves the stand-in. */
  listProcesses(): Promise<ProcessRow[]>;
  isAlive(pid: number): boolean;
  process: {
    on(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
    exit(code: number): void;
  };
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for the server to answer (90 s, like the app). */
  readyTimeoutMs?: number;
  /** How long to wait for the server's workers after it exits. */
  workerWaitMs?: number;
  /** How often the server's child processes are recorded. */
  trackEveryMs?: number;
  /**
   * How long the root's path is watched after its removal when a worker may have been missed:
   * a worker notices its server is gone within about 2 s and stops within 1.5 s more
   * (`worker-lifecycle.ts`), writing its timing report as it does.
   */
  recreatedRootWatchMs?: number;
}

/**
 * How long a forwarded signal, or the shutdown, waits for a process listing before it goes on
 * without it: a `ps` that hangs never holds back a signal or the cleanup.
 */
const LISTING_WAIT_MS = 1000;

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** What `/api/credentials/status` says: nothing yet, a demo server (ready or not), or another app. */
function readDemoStatus(body: unknown): 'none' | 'starting' | 'ready' | 'not-demo' {
  if (body === null || typeof body !== 'object') return 'none';
  const record = body as { status?: unknown; demo?: unknown };
  if (typeof record.status !== 'string') return 'none';
  if (record.demo !== true) return 'not-demo';
  return record.status === 'ready' ? 'ready' : 'starting';
}

export async function runDemoLauncher(deps: DemoLauncherDeps): Promise<void> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const parsed = parseDemoArgs(deps.argv);
  if (parsed.kind === 'help') {
    deps.out(DEMO_USAGE);
    deps.process.exit(0);
    return;
  }
  if (parsed.kind === 'error') {
    deps.err(`[demo] ${parsed.message}\n`);
    deps.err(DEMO_USAGE);
    deps.process.exit(2);
    return;
  }
  const args = parsed.args;
  const fail = (message: string): void => {
    deps.err(message);
    deps.process.exit(1);
  };

  // 0. A root parent the demo may not use stops it before anything is built, started or written.
  if (args.rootParent !== undefined) {
    try {
      assertDemoRootParent(args.rootParent, deps.checkoutRoot);
    } catch (error) {
      return fail(`[demo] ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 1. Nothing this process does may leave the machine.
  await deps.installNetGuard();

  // 2. The build.
  const buildIdMtimeMs = deps.build.buildIdMtimeMs();
  const portStates =
    args.build && buildIdMtimeMs !== null
      ? await Promise.all(
          [APP_PORT, DEFAULT_DEMO_PORT].map(async (port) => ({
            port,
            state: await deps.build.probe(port),
          }))
        )
      : [];
  const decision = decideDemoBuild({
    buildIdMtimeMs,
    newestSourceMtimeMs: deps.build.newestSourceMtimeMs(),
    forceBuild: args.build,
    hasDemoSupport: buildIdMtimeMs !== null && deps.build.hasDemoSupport(),
    portStates,
  });
  if (decision.action === 'refuse') return fail(decision.message);
  if (decision.action === 'build') {
    deps.out(`[demo] building the web app (${decision.reason})…`);
    try {
      deps.build.run(demoBuildEnv(deps.env));
    } catch {
      return fail('[demo] the web build failed: read its output above.');
    }
    if (!deps.build.hasDemoSupport()) {
      return fail('[demo] the new web build has no demo support; the demo cannot run on it.');
    }
  } else if (decision.notice !== null) {
    deps.err(decision.notice);
  }

  // 3. The port.
  let port = args.port ?? DEFAULT_DEMO_PORT;
  if (!(await deps.isPortFree(port))) {
    if (args.port !== undefined) {
      return fail(`[demo] port ${port} is taken. Pick another with --port, or leave it out.`);
    }
    port = await deps.freePort();
    deps.out(`[demo] port ${DEFAULT_DEMO_PORT} is taken; using ${port}.`);
  }
  const url = `http://localhost:${port}`;

  // A signal before the server exists still cleans up what was made so far.
  const running: { server?: DemoServerProcess; trackTimer?: NodeJS.Timeout } = {};
  let stopRequested = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    deps.process.on(signal, () => {
      if (running.server === undefined) stopRequested = true;
    });
  }

  // 4. The stand-in YNAB, then the root that records its address.
  const standIn = await startYnabStandIn({
    model: createDemoYnabModel(israelYmd(now())),
    token: DEMO_YNAB_TOKEN,
  });
  let root: string;
  try {
    root = await createDemoRoot({
      ynabBaseUrl: standIn.baseUrl,
      checkoutRoot: deps.checkoutRoot,
      ...(args.rootParent !== undefined ? { parent: args.rootParent } : {}),
    });
  } catch (error) {
    await standIn.close();
    return fail(
      `[demo] could not create the temporary project root: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  deps.out('[demo] Demo data: nothing here is real, nothing is sent anywhere.');
  deps.out(`[demo] stand-in YNAB on ${standIn.baseUrl}`);
  deps.out(`[demo] temporary project root: ${root}`);

  // The server's descendants (its sync workers), from `ps`. A pid the latest listing no longer
  // shows has exited and is forgotten, so a reused pid is never waited for.
  const tracked = new Set<number>();
  let psWarned = false;
  let listing: Promise<boolean> | null = null;
  const listOnce = async (serverPid: number): Promise<boolean> => {
    try {
      const rows = await deps.listProcesses();
      const present = new Set(rows.map((row) => row.pid));
      for (const pid of tracked) if (!present.has(pid)) tracked.delete(pid);
      for (const child of descendantPids(rows, serverPid)) tracked.add(child);
      return true;
    } catch {
      // silent-ok: the next tick tries again. Said once: without `ps` the launcher cannot wait for a
      // stopping worker before it removes the root.
      if (!psWarned)
        deps.err('[demo] could not list processes (ps); stopping may leave files behind.');
      psWarned = true;
      return false;
    }
  };
  /** One listing at a time; `fresh` waits out one in flight (taken earlier) and lists again. */
  const track = async (fresh = false): Promise<boolean> => {
    const pid = running.server?.pid;
    if (pid === undefined) return false;
    if (listing !== null) {
      const inFlight = listing;
      if (!fresh) return inFlight;
      await inFlight;
      if (listing !== null) return listing; // another fresh one started meanwhile
    }
    listing = listOnce(pid).finally(() => {
      listing = null;
    });
    return listing;
  };
  // Whether the latest listing was taken at a forwarded signal, after which the server starts
  // nothing: then no worker can have been missed.
  let listedAtSignal = false;

  let shuttingDown = false;
  const shutdown = async (code: number): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(running.trackTimer);
    if (listing !== null) await Promise.race([listing, sleep(LISTING_WAIT_MS)]);
    const deadline = now() + (deps.workerWaitMs ?? 15_000);
    while ([...tracked].some((pid) => deps.isAlive(pid)) && now() < deadline) await sleep(100);
    const left = [...tracked].filter((pid) => deps.isAlive(pid));
    if (left.length > 0) {
      deps.err(`[demo] still running after the server stopped: ${left.join(', ')}`);
    }
    await standIn.close();
    if (args.keep) {
      deps.out(`[demo] kept the temporary project root: ${root}`);
    } else {
      try {
        await removeDemoRoot(root);
        deps.out('[demo] removed the temporary project root.');
        // A worker no listing saw, or one that outlived the wait, may still write as it stops.
        const missed = running.server?.pid !== undefined && !listedAtSignal;
        if (missed || left.length > 0) await watchForRecreatedRoot();
      } catch (error) {
        deps.err(
          `[demo] could not remove ${root}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    deps.process.exit(code);
  };
  /** Remove what a late worker's write makes of the root's path, for a few seconds. */
  const watchForRecreatedRoot = async (): Promise<void> => {
    const until = now() + (deps.recreatedRootWatchMs ?? 5_000);
    let said = false;
    while (now() < until) {
      await sleep(100);
      if ((await removeRecreatedDemoRoot(root)) && !said) {
        deps.err(
          '[demo] a worker wrote into the temporary project root after it was removed; removed it again.'
        );
        said = true;
      }
    }
  };
  if (stopRequested) return shutdown(130);

  // 5. The server, with the demo environment, its signals forwarded.
  deps.out(`[demo] starting the web server on ${url} (this machine only)…`);
  let server: DemoServerProcess;
  try {
    server = deps.startServer(
      port,
      demoServerEnv(deps.env, { root, ynabBaseUrl: standIn.baseUrl })
    );
  } catch (error) {
    deps.err(
      `[demo] could not start next start: ${error instanceof Error ? error.message : String(error)}`
    );
    return shutdown(1);
  }
  running.server = server;
  forwardSignalsAndExit(
    server,
    port,
    {
      on: (event, listener) =>
        deps.process.on(event, () => {
          // The workers, listed while the server is still there to be their parent, then the
          // signal. A `ps` that does not answer in time does not hold the signal back.
          const listed = track(true).then((ok) => {
            if (ok) listedAtSignal = true;
          });
          void Promise.race([listed, sleep(LISTING_WAIT_MS)]).then(listener);
        }),
      exit: (code) => void shutdown(code),
    },
    '[demo]',
    (line) => deps.err(line)
  );
  running.trackTimer = setInterval(() => void track(), deps.trackEveryMs ?? 1000);

  const readyTimeoutMs = deps.readyTimeoutMs ?? 90_000;
  const readyBy = now() + readyTimeoutMs;
  while (!shuttingDown && now() < readyBy) {
    const status = readDemoStatus(await deps.serverStatus(port));
    if (status === 'ready') {
      deps.out(`[demo] ready: ${url}`);
      // 6.
      if (args.open) deps.openBrowser(url);
      deps.out('[demo] Ctrl-C stops the demo and removes its temporary files.');
      return;
    }
    if (status === 'not-demo') {
      deps.err('[demo] the server on that port is not in demo mode; stopping it.');
      server.kill('SIGTERM');
      return;
    }
    await sleep(500);
  }
  if (!shuttingDown) {
    deps.err(`[demo] the server did not answer within ${readyTimeoutMs / 1000} s; stopping it.`);
    server.kill('SIGTERM');
  }
}
