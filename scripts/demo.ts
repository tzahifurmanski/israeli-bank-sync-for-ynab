/**
 * scripts/demo.ts — `npm run demo`: the real app on invented data (DECISIONS #129).
 *
 * One command, no bank, no YNAB account, no 1Password, and no connection off this machine from
 * the launcher, server or worker (the guard does not cover a first run's build). The lifecycle lives in
 * `src/launcher/demo-launcher.ts` (tested); this file only supplies the real effects: the
 * shared web build (`web/.next`, the app's own, never rebuilt implicitly), `next start` on
 * 127.0.0.1 (`nextStartArgs`), `ps` for the server's workers, and the browser.
 *
 * npm runs it as `node --import tsx scripts/demo.ts`, never under the `tsx` CLI, which could
 * SIGKILL this script before it forwards a signal and leave `next start` running (DECISIONS #83).
 *
 * Usage: npm run demo -- [--port <n>] [--no-open] [--keep] [--build] [--root-parent <dir>]
 */
import { execFile, execFileSync, spawn } from 'child_process';
import net from 'net';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import { DEMO_BUILD_SENTINEL } from '../src/sync/demo-mode.js';
import { demoThreadPreload, installDemoNetGuardInProcess } from '../src/sync/demo-net-guard.js';
import { runDemoLauncher } from '../src/launcher/demo-launcher.js';
import { parseProcessRows } from '../src/launcher/demo-plan.js';
import { WEB_BUILD_NPM_ARGS, watchedSourceRoots } from '../src/launcher/build-freshness.js';
import { buildIdMtimeMs, newestMtimeMs, treeContains } from '../src/launcher/fs-scan.js';
import { classifyPort, classifyProbeError } from '../src/launcher/probe.js';
import { nextStartArgs } from '../src/launcher/server-args.js';
import { openBrowser } from '../src/launcher/open-browser.js';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const execFileAsync = promisify(execFile);
const WEB_DIR = join(ROOT_DIR, 'web');

/** `GET /api/credentials/status` on `port`: the JSON, or a classified failure. */
async function getStatus(
  port: number,
  timeoutMs: number
): Promise<{ reachable: true; body: unknown } | { reachable: false; error: unknown }> {
  try {
    const res = await fetch(`http://localhost:${port}/api/credentials/status`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    // silent-ok: an answer that is not JSON is not from this app, which the launcher says.
    return { reachable: true, body: await res.json().catch(() => undefined) };
  } catch (error) {
    return { reachable: false, error };
  }
}

/** Whether 127.0.0.1:`port` can be bound right now (`port` 0: any free port). */
function listenOnce(port: number): Promise<number | null> {
  return new Promise((done) => {
    const server = net.createServer();
    server.once('error', () => done(null));
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      const bound = address !== null && typeof address === 'object' ? address.port : null;
      server.close(() => done(bound));
    });
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // silent-ok: the refusal is the answer: the process exists or it does not.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

void runDemoLauncher({
  argv: process.argv.slice(2),
  checkoutRoot: ROOT_DIR,
  env: process.env,
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  installNetGuard: () =>
    installDemoNetGuardInProcess('launcher', { threadPreload: demoThreadPreload(ROOT_DIR) }),
  build: {
    buildIdMtimeMs: () => buildIdMtimeMs(WEB_DIR),
    newestSourceMtimeMs: () => Math.max(0, ...watchedSourceRoots(ROOT_DIR).map(newestMtimeMs)),
    hasDemoSupport: () => treeContains(join(WEB_DIR, '.next', 'server'), DEMO_BUILD_SENTINEL),
    probe: async (port) => {
      const outcome = await getStatus(port, 3000);
      return classifyPort(
        outcome.reachable
          ? { reachable: true, body: outcome.body }
          : { reachable: false, ...classifyProbeError(outcome.error) }
      );
    },
    run: (env) => {
      execFileSync('npm', [...WEB_BUILD_NPM_ARGS], { stdio: 'inherit', cwd: ROOT_DIR, env });
    },
  },
  isPortFree: async (port) => (await listenOnce(port)) !== null,
  freePort: async () => {
    const port = await listenOnce(0);
    if (port === null) throw new Error('no free port on 127.0.0.1');
    return port;
  },
  // `next` is hoisted to the root node_modules/.bin. Not detached: Ctrl-C in this terminal
  // reaches it too, and the launcher forwards a signal sent to it alone.
  startServer: (port, env) =>
    spawn(join(ROOT_DIR, 'node_modules', '.bin', 'next'), nextStartArgs(port), {
      cwd: WEB_DIR,
      stdio: 'inherit',
      env,
    }),
  serverStatus: async (port) => {
    const outcome = await getStatus(port, 2000);
    return outcome.reachable ? outcome.body : undefined;
  },
  openBrowser: (url) => {
    openBrowser(url, '[demo]', (cmd, args) => execFileSync(cmd, args, { stdio: 'ignore' }));
  },
  // Asynchronous: this process also serves the stand-in YNAB, which a synchronous `ps` every
  // second would stall. Bounded, so a hung `ps` is a failed listing, not a stuck launcher.
  listProcesses: async () => {
    const { stdout } = await execFileAsync('ps', ['-A', '-o', 'pid=,ppid='], {
      encoding: 'utf8',
      timeout: 5000,
    });
    return parseProcessRows(stdout);
  },
  isAlive,
  process: {
    on: (event, listener) => process.on(event, listener),
    exit: (code) => process.exit(code),
  },
}).catch((error: unknown) => {
  console.error('[demo] fatal error:', error);
  process.exit(1);
});
