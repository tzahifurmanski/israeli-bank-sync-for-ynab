/**
 * scripts/app.ts — the standalone app's single-command launcher (`npm run app`).
 *
 * Behavior, in order:
 *   0. Node: a version older than `engines.node` in package.json gets a warning, never a
 *      refusal (src/launcher/update-notice.ts, DECISIONS #140).
 *   1. Already-running check: if this app already answers
 *      `GET /api/credentials/status` on port 3141, say whether it was built from this
 *      checkout (its build stamp against the checkout's commit, DECISIONS #140) and, when it
 *      was not, how to restart it; then open the browser and exit. It never stops or rebuilds
 *      the running app (src/launcher/running-app.ts).
 *      A listener that ACCEPTS the connection but does not answer within 3s is a
 *      TAKEN port, not a free one (typically this app, still inside its own
 *      boot-time 1Password prompt in another terminal) — exit with a hint instead
 *      of racing `next start` into `EADDRINUSE` (src/launcher/probe.ts).
 *   2. Build freshness: first, when node_modules does not match package-lock.json or lacks a
 *      patch from patches/, say what to run (`npm install`; it is never run from here). Then
 *      `web/.next/BUILD_ID` missing, `--build` passed, or the
 *      build older than the newest watched source file →
 *      `npm run build --workspace=web` (the pure decision lives in
 *      `src/launcher/decide.ts`). Production builds inline the real bank-sync
 *      runner by default via `web/next.config.ts`'s `env` block — no special
 *      build env needed here.
 *   3. Start: spawn `next start -p 3141 -H 127.0.0.1` in `web/` (loopback only — see
 *      `src/launcher/server-args.ts`), INHERITING stdio — the
 *      launcher IS the server's terminal, because the server's one `op read`
 *      (in `web/src/instrumentation.ts`) may need to prompt for a 1Password
 *      biometric unlock right there.
 *   4. Wait ready: poll `/api/credentials/status` every second for up to 90s
 *      (the biometric prompt waits on the user, so we wait too), then open
 *      the browser regardless of whether credentials came up `ready` or
 *      `error` — the UI's credentials gate has its own Retry button.
 *   5. Forward SIGINT/SIGTERM to the child and exit with its exit code
 *      (`src/launcher/forward-signals.ts`).
 *
 * This script never calls `op` itself — the one prompt happens inside
 * `next start`'s instrumentation hook, in the terminal this script inherited.
 *
 * Usage: npm run app -- [--build]
 *
 * npm runs it as `node --import tsx scripts/app.ts`, never under the `tsx` CLI, which can
 * SIGKILL this script before step 5 forwards a signal (DECISIONS #83).
 */
import { execFileSync, spawn } from 'child_process';
import { join, resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { shouldRebuild } from '../src/launcher/decide.js';
import { parseArgs } from '../src/launcher/args.js';
import { newestMtimeMs, buildIdMtimeMs } from '../src/launcher/fs-scan.js';
import {
  describeBlockedPort,
  describeProbeWarning,
  readStatusBody,
} from '../src/launcher/probe.js';
import { nextStartArgs } from '../src/launcher/server-args.js';
import { forwardSignalsAndExit } from '../src/launcher/forward-signals.js';
import { WEB_BUILD_NPM_ARGS, watchedSourceRoots } from '../src/launcher/build-freshness.js';
import { withNextTelemetryOff } from '../src/launcher/next-env.js';
import { openBrowser as openBrowserWith } from '../src/launcher/open-browser.js';
import { readInstallState, readNodeRequirement } from '../src/launcher/install-state.js';
import {
  ALREADY_RUNNING_PROBE_MS,
  attachToRunningApp,
  probeStatus,
} from '../src/launcher/running-app.js';
import {
  describeBuildFailure,
  describeInstall,
  nodeWarning,
} from '../src/launcher/update-notice.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const WEB_DIR = join(ROOT_DIR, 'web');
const PORT = 3141;
const BASE_URL = `http://localhost:${PORT}`;
const WAIT_READY_POLL_MS = 1000;

const USAGE = `Usage: npm run app -- [--build]

Single-command launcher for the standalone app: rebuilds the web workspace
if it looks stale, starts \`next start\` on port ${PORT} (this machine only), waits for the
credentials load to settle (the one 1Password biometric prompt), then opens
the browser.

  --build   Force a rebuild even if web/.next looks up to date.
  --help    Show this help text and exit.
`;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function openBrowser(url: string): void {
  openBrowserWith(url, '[app]', (cmd, args) => execFileSync(cmd, args, { stdio: 'ignore' }));
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.kind === 'help') {
    console.log(USAGE);
    process.exit(0);
  }
  if (parsed.kind === 'error') {
    console.error(`Unknown flag: ${parsed.flag}\n`);
    console.error(USAGE);
    process.exit(1);
  }
  const { forceBuild } = parsed.args;

  // 0. Node older than the project asks: a warning, never a refusal.
  const nodeLine = nodeWarning({
    version: process.version,
    ...readNodeRequirement(ROOT_DIR),
    tag: '[app]',
  });
  if (nodeLine !== null) console.warn(nodeLine);

  // 1. Already-running check. Bare reachability isn't enough — something else could be
  // squatting on the port, and a listener that never answers is still a listener. When this
  // app is there, it says whether it runs this checkout's code, then opens the browser.
  const probeOpts = { port: PORT, timeoutMs: ALREADY_RUNNING_PROBE_MS };
  const attached = await attachToRunningApp({
    port: PORT,
    rootDir: ROOT_DIR,
    forceBuild,
    out: (line) => console.log(line),
    warn: (line) => console.warn(line),
    openBrowser,
  });
  if (attached.attached) process.exit(0);
  const portState = attached.state;
  const blocked = describeBlockedPort(portState, probeOpts);
  if (blocked !== null) {
    console.error(blocked);
    process.exit(1);
  }
  const warning = describeProbeWarning(portState, PORT);
  if (warning !== null) console.warn(warning);

  // 2. Build freshness. node_modules first: what to run when it is behind the checkout (the
  // launcher never runs `npm install`), said before a build it could break.
  const install = readInstallState(ROOT_DIR);
  for (const line of describeInstall(install, '[app]')) console.warn(line);
  // Any production build inlines the real bank-sync runner
  // by default (web/next.config.ts `env`), so a plain inherited env suffices.
  const decision = shouldRebuild({
    buildIdMtimeMs: buildIdMtimeMs(WEB_DIR),
    newestSourceMtimeMs: Math.max(0, ...watchedSourceRoots(ROOT_DIR).map(newestMtimeMs)),
    forceBuild,
  });
  if (decision.rebuild) {
    console.log(`[app] building web workspace (${decision.reason})…`);
    try {
      execFileSync('npm', [...WEB_BUILD_NPM_ARGS], {
        stdio: 'inherit',
        cwd: ROOT_DIR,
        env: withNextTelemetryOff(process.env),
      });
    } catch (error) {
      const hint = describeBuildFailure(install, '[app]');
      if (hint === null) throw error;
      console.error(hint);
      process.exit(1);
    }
  } else {
    console.log('[app] build is up to date — skipping.');
  }

  // 3. Start. `next` is hoisted to the ROOT node_modules/.bin by the npm workspace,
  // not web/node_modules/.bin. NOT detached — this launcher owns the child and stays
  // attached so instrumentation's `op read` can prompt on this same terminal.
  // `nextStartArgs` binds the server to the loopback interface: nothing off this machine can
  // connect to it (src/launcher/server-args.ts).
  const startArgs = nextStartArgs(PORT);
  console.log(`[app] starting next ${startArgs.join(' ')} …`);
  const nextBin = join(ROOT_DIR, 'node_modules', '.bin', 'next');
  // No NEXT_PUBLIC_REAL_SYNC here on purpose: the var is read only by client code
  // and inlined at build time — the production build carries it by default via
  // web/next.config.ts's `env` block.
  const child = spawn(nextBin, startArgs, {
    cwd: WEB_DIR,
    stdio: 'inherit',
    env: withNextTelemetryOff(process.env),
  });

  // 5. Forward signals so Ctrl-C (etc.) reaches the actual server process, and exit with the
  // server's code once it has exited (src/launcher/forward-signals.ts). Registered right after
  // the spawn, before any await, so no signal can arrive before the handlers exist.
  forwardSignalsAndExit(child, PORT);

  // 4. Wait ready: poll every second for up to 90s.
  const deadline = Date.now() + 90_000;
  let settled = false;
  while (Date.now() < deadline) {
    const probe = await probeStatus(PORT, WAIT_READY_POLL_MS);
    if (probe.reachable) {
      settled = true;
      const { status, errorMessage } = readStatusBody(probe.body);
      if (status === 'ready') {
        console.log('[app] credentials loaded — opening the browser.');
      } else if (status === 'error') {
        console.error(`[app] credentials failed to load: ${errorMessage ?? 'unknown error'}`);
        console.error(
          '[app] opening the browser anyway — the credentials gate has a Retry button.'
        );
      } else {
        console.log(`[app] server responded (status: ${String(status)}) — opening the browser.`);
      }
      openBrowser(BASE_URL);
      break;
    }
    await sleep(WAIT_READY_POLL_MS);
  }
  if (!settled) {
    console.error(
      `[app] server did not respond within 90s — check the logs above. It may still be starting; ` +
        `the launcher is staying attached (Ctrl-C to stop it).`
    );
  }
  // Fall through: the launcher stays attached, waiting on the child's 'exit' handler above.
}

main().catch((error: unknown) => {
  console.error('[app] fatal error:', error);
  process.exit(1);
});
