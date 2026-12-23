/**
 * `npm run app`'s first step (`scripts/app.ts`): is this app already answering on the port, and if
 * so, was it built from this checkout? (DECISIONS #140.) When it is there, the launcher says
 * whether it is out of date and what to run, opens the browser and exits, as before; it never
 * stops or rebuilds a running app. The probe, the checkout reads and the output are injectable,
 * so `src/ci/launcher-update-notice.test.ts` runs this same function against a stand-in app on a
 * free port, never 3141.
 */
import { parseBuildStamp, type BuildStamp } from '../sync/build-stamp.js';
import { WATCHED_PATHS, watchedSourceRoots } from './build-freshness.js';
import { newestMtimeMs } from './fs-scan.js';
import { gitHead, pathsChangedBetween } from './git-head.js';
import { readInstallState, type InstallState } from './install-state.js';
import { classifyPort, classifyProbeError, type PortState, type ProbeOutcome } from './probe.js';
import {
  describeInstall,
  describeRunningApp,
  judgeRunningApp,
  type CheckoutFacts,
} from './update-notice.js';

/**
 * The already-running probe waits longer than one wait-ready poll: a listener still inside its
 * boot-time 1Password prompt answers nothing for many seconds, and reading that as "free" is the
 * EADDRINUSE trap (`./probe.ts`).
 */
export const ALREADY_RUNNING_PROBE_MS = 3000;

const TAG = '[app]';

export const appUrl = (port: number): string => `http://localhost:${port}`;

/** `GET /api/credentials/status` on `port`. Never throws: a rejection is classified, not swallowed. */
export async function probeStatus(port: number, timeoutMs: number): Promise<ProbeOutcome> {
  try {
    const res = await fetch(`${appUrl(port)}/api/credentials/status`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    // silent-ok: an answer that is not JSON is not from this app, which the caller says.
    const body: unknown = await res.json().catch(() => undefined);
    return { reachable: true, body };
  } catch (error) {
    return { reachable: false, ...classifyProbeError(error) };
  }
}

/** The running app's build stamp from its status body, or null when it reports none it can read. */
export function readRunningBuild(body: unknown): BuildStamp | null {
  if (body === null || typeof body !== 'object' || !('build' in body)) return null;
  return parseBuildStamp(body.build);
}

/**
 * This checkout's commit, its newest watched source time, and a way to ask git whether a watched
 * path changed since another commit. Read only when the app is there (here, and in
 * `npm run doctor`'s build check).
 */
export function readCheckout(rootDir: string): CheckoutFacts {
  const commit = gitHead(rootDir);
  return {
    commit,
    newestSourceMtimeMs: Math.max(0, ...watchedSourceRoots(rootDir).map(newestMtimeMs)),
    ...(commit === null
      ? {}
      : {
          watchedChangedSince: (since: string) =>
            pathsChangedBetween(rootDir, since, commit, WATCHED_PATHS),
        }),
  };
}

export interface AttachDeps {
  port: number;
  /** The checkout the launcher runs from. */
  rootDir: string;
  forceBuild: boolean;
  out(line: string): void;
  warn(line: string): void;
  openBrowser(url: string): void;
  probe?: (port: number, timeoutMs: number) => Promise<ProbeOutcome>;
  checkout?: (rootDir: string) => CheckoutFacts;
  install?: (rootDir: string) => InstallState;
}

export type AttachResult = { attached: true } | { attached: false; state: PortState };

/**
 * Probe the port. When this app answers: say whether it runs this checkout's code (and what to
 * run when not), open the browser, and report `attached` (the launcher exits 0). Otherwise hand
 * the port state back: free, taken by something else, slow, or unknown.
 */
export async function attachToRunningApp(deps: AttachDeps): Promise<AttachResult> {
  const outcome = await (deps.probe ?? probeStatus)(deps.port, ALREADY_RUNNING_PROBE_MS);
  const state = classifyPort(outcome);
  if (state.kind !== 'this-app' || !outcome.reachable) return { attached: false, state };

  const url = appUrl(deps.port);
  if (deps.forceBuild) {
    deps.warn(
      `${TAG} --build was ignored — the app is already running. Stop the running server ` +
        '(Ctrl-C in its terminal) and re-run to force a rebuild.'
    );
  }
  deps.out(`${TAG} already running at ${url} (status: ${state.status}) — opening the browser.`);
  const verdict = judgeRunningApp(
    readRunningBuild(outcome.body),
    (deps.checkout ?? readCheckout)(deps.rootDir)
  );
  const install = (deps.install ?? readInstallState)(deps.rootDir);
  for (const line of describeInstall(install, TAG)) deps.warn(line);
  for (const line of describeRunningApp({ url, verdict, install, tag: TAG })) deps.warn(line);
  deps.openBrowser(url);
  return { attached: true };
}
