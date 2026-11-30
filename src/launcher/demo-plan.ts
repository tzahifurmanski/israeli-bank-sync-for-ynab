/**
 * Pure decisions behind `npm run demo` (`scripts/demo.ts`, `./demo-launcher.ts`, DECISIONS #129):
 * whether to build, what environment the demo server gets, and which processes are the
 * server's. No I/O here.
 */
import { DEMO_ENV, DEMO_YNAB_URL_ENV } from '../sync/demo-mode.js';
import { NEXT_TELEMETRY_ENV } from './next-env.js';
import type { PortState } from './probe.js';

/** The pause between two sign-ins to one bank, in a demo: short, but long enough to watch. */
export const DEMO_STAGGER_MS = 6000;

export type DemoBuildDecision =
  | { action: 'build'; reason: string }
  | { action: 'use'; notice: string | null }
  | { action: 'refuse'; message: string };

export interface DemoBuildInput {
  /** `web/.next/BUILD_ID`'s mtime, or `null` when there is no build. */
  buildIdMtimeMs: number | null;
  newestSourceMtimeMs: number;
  forceBuild: boolean;
  /** Whether the existing build carries demo support (`DEMO_BUILD_SENTINEL`). */
  hasDemoSupport: boolean;
  /** What answers on the app's port and the demo's, probed only for `--build`. */
  portStates: ReadonlyArray<{ port: number; state: PortState }>;
}

/**
 * The demo shares the app's build (`web/.next`). It builds when there is none; with `--build` it
 * rebuilds, unless it can tell a server from this checkout is running on that build (a rebuild
 * would pull the build out from under it). Otherwise it never rebuilds: a stale build gets one
 * line saying how to rebuild, and a build without demo support is refused, because that server
 * would ignore the demo switch.
 */
export function decideDemoBuild(input: DemoBuildInput): DemoBuildDecision {
  const rebuildHint = 'Rebuild it with: npm run demo -- --build';
  if (input.buildIdMtimeMs === null) return { action: 'build', reason: 'no web build yet' };
  if (input.forceBuild) {
    const serving = input.portStates.find(
      ({ state }) => state.kind === 'this-app' || state.kind === 'slow'
    );
    if (serving) {
      return {
        action: 'refuse',
        message:
          `[demo] --build refused: a server answers on port ${serving.port}, probably this app ` +
          'running on the build a rebuild would replace. Stop it first, or run the demo without ' +
          '--build. (Only ports ' +
          input.portStates.map(({ port }) => port).join(' and ') +
          ' are checked: a server from this checkout on any other port cannot be detected.)',
      };
    }
    return { action: 'build', reason: '--build' };
  }
  if (!input.hasDemoSupport) {
    return {
      action: 'refuse',
      message:
        '[demo] the existing web build has no demo support (it was built before demo mode ' +
        `existed, or from other sources), and the demo never runs on such a build. ${rebuildHint}`,
    };
  }
  return {
    action: 'use',
    notice:
      input.buildIdMtimeMs < input.newestSourceMtimeMs
        ? `[demo] the web build is older than the source; using it anyway. ${rebuildHint}`
        : null,
  };
}

/** Variables passed from the launcher's environment to the demo server, and nothing else. */
const PASS_THROUGH = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LANGUAGE',
  'TERM',
  'TZ',
  'NO_COLOR',
  'FORCE_COLOR',
]);

/**
 * The demo server's whole environment: an allow-list of the launcher's (locale, temp directory,
 * PATH) and the demo's own settings. Nothing that points at real data passes: no
 * `YNAB_SYNC_TEST_YNAB_BASE_URL`, `YNAB_TOKEN_REF`, `YNAB_SYNC_OP_*`, `ISRAELI_BANKS_*`,
 * `YNAB_BUDGET_ID`, `YNAB_SYNC_ONEZERO_CLIENT_PEM` (the server's OneZero check then reads the
 * demo root's own throwaway pair), `NEXT_PUBLIC_REAL_SYNC` or `NODE_OPTIONS`. `YNAB_SYNC_FAKE_CREDENTIALS` is
 * set too, as a second lock on the 1Password read.
 */
export function demoServerEnv(
  parent: Readonly<Record<string, string | undefined>>,
  settings: { root: string; ynabBaseUrl: string; staggerMs?: number }
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parent)) {
    if (value !== undefined && (PASS_THROUGH.has(key) || key.startsWith('LC_'))) env[key] = value;
  }
  return {
    ...env,
    [DEMO_ENV]: '1',
    [DEMO_YNAB_URL_ENV]: settings.ynabBaseUrl,
    YNAB_SYNC_PROJECT_ROOT: settings.root,
    YNAB_SYNC_FAKE_CREDENTIALS: '1',
    SYNC_STAGGER_MS: String(settings.staggerMs ?? DEMO_STAGGER_MS),
    [NEXT_TELEMETRY_ENV]: '1',
  };
}

/**
 * The environment for `npm run build` when the demo builds: the launcher's, minus anything that
 * would change what the build inlines or where it writes, plus no telemetry. The result is the
 * same build `npm run app` makes.
 */
export function demoBuildEnv(
  parent: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parent)) {
    if (value !== undefined && key !== 'NEXT_PUBLIC_REAL_SYNC' && key !== 'NEXT_DIST_DIR') {
      env[key] = value;
    }
  }
  return { ...env, [NEXT_TELEMETRY_ENV]: '1' };
}

/** One `ps -A -o pid=,ppid=` row. */
export interface ProcessRow {
  pid: number;
  ppid: number;
}

/** Parse `ps -A -o pid=,ppid=` output; lines that are not two numbers are ignored. */
export function parseProcessRows(output: string): ProcessRow[] {
  return output.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]) }] : [];
  });
}

/** Every descendant of `rootPid` in `rows` (children, their children, …), `rootPid` excluded. */
export function descendantPids(rows: readonly ProcessRow[], rootPid: number): number[] {
  const found: number[] = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    const parent = queue.shift() as number;
    for (const row of rows) {
      if (row.ppid === parent && row.pid !== rootPid && !found.includes(row.pid)) {
        found.push(row.pid);
        queue.push(row.pid);
      }
    }
  }
  return found;
}
