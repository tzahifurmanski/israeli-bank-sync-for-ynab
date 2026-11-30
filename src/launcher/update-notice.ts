/**
 * What `npm run app` says about versions (DECISIONS #140): whether the app already running on
 * the port was built from this checkout, what to run when it was not, whether `node_modules` is
 * behind the checkout, and whether Node is older than `engines` asks. Pure: the facts come from
 * `./running-app.ts`, `./install-state.ts` and `./git-head.ts`, and the launcher prints the lines.
 *
 * The launcher never stops, kills or rebuilds the running app, and never runs `npm install`: it
 * says what to run, and goes on as before (it opens the browser, or builds and starts).
 */
import { isCommitId, type BuildStamp } from '../sync/build-stamp.js';
import { nodeIsBelow, type InstallState } from './install-state.js';
import { cleanTerminalText } from './probe.js';

/** The checkout the launcher runs from: its commit (null without git) and its newest source time. */
export interface CheckoutFacts {
  commit: string | null;
  newestSourceMtimeMs: number;
  /**
   * Whether a watched file (`WATCHED_PATHS`, `./build-freshness.ts`) differs between `commit` and
   * the checkout's commit: `null` when git cannot tell. Absent, a different commit counts as
   * changed.
   */
  watchedChangedSince?: (commit: string) => boolean | null;
}

export type RunningAppVerdict =
  | { kind: 'current' }
  | { kind: 'dev' }
  | { kind: 'no-stamp' }
  | { kind: 'other-commit'; running: string; checkout: string }
  | { kind: 'changed-since'; builtAt: string };

/**
 * Whether the app answering on the port runs this checkout's code. `running` is its stamp, or
 * null when it reports none (an app from before stamps, which is older than this checkout).
 * With a commit on both sides git decides: another commit is out of date only when a watched file
 * differs between the two, or git cannot tell, so a documentation-only pull (after which
 * `npm run app` rightly skips the build) never leaves a notice that no restart clears. A file
 * merely touched, or edited without a commit, since the build does not count. Without a commit on
 * one side (a tarball, or no git), a watched source file newer than the build does.
 */
export function judgeRunningApp(
  running: BuildStamp | null,
  checkout: CheckoutFacts
): RunningAppVerdict {
  if (running === null) return { kind: 'no-stamp' };
  if (running.kind === 'dev') return { kind: 'dev' };
  const checkoutCommit = isCommitId(checkout.commit) ? checkout.commit : null;
  if (running.commit !== null && checkoutCommit !== null) {
    if (running.commit === checkoutCommit) return { kind: 'current' };
    const changed = checkout.watchedChangedSince?.(running.commit) ?? null;
    return changed === false
      ? { kind: 'current' }
      : { kind: 'other-commit', running: running.commit, checkout: checkoutCommit };
  }
  return checkout.newestSourceMtimeMs > Date.parse(running.builtAt)
    ? { kind: 'changed-since', builtAt: running.builtAt }
    : { kind: 'current' };
}

const REBUILD = 'npm run app -- --build';

/**
 * The install step `install` calls for, or null when `node_modules` is fine (or cannot be told).
 * `npm run doctor` gives the same step (`./doctor-checks.ts`).
 */
export function installCommand(install: InstallState): string | null {
  if (install.unpatched.length > 0) {
    const dirs = install.unpatched.map((p) => cleanTerminalText(p.packageDir));
    return `rm -rf ${dirs.join(' ')} && npm install`;
  }
  return install.lockfile.kind === 'mismatch' ? 'npm install' : null;
}

/** What to run after stopping the old app: the install step when one is due, then a forced rebuild. */
export function restartCommand(install: InstallState): string {
  const step = installCommand(install);
  return step === null ? REBUILD : `${step} && ${REBUILD}`;
}

const shortCommit = (commit: string): string => commit.slice(0, 12);

/** `2026-11-28T08:30:00.000Z` → `2026-11-28 08:30 UTC` (the stamp is already a checked instant). */
const shortInstant = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** The out-of-date notice and the restart line; nothing when the running app is current or dev. */
export function describeRunningApp({
  url,
  verdict,
  install,
  tag,
}: {
  url: string;
  verdict: RunningAppVerdict;
  install: InstallState;
  tag: string;
}): string[] {
  const head = `${tag} the app already running at ${url} is out of date:`;
  let why: string;
  switch (verdict.kind) {
    case 'current':
    case 'dev':
      return [];
    case 'no-stamp':
      why = 'it is older than this checkout (it does not say which version it was built from).';
      break;
    case 'other-commit':
      why = `it was built from commit ${shortCommit(verdict.running)}, and this checkout is at ${shortCommit(verdict.checkout)}.`;
      break;
    case 'changed-since':
      why = `files in this checkout changed after it was built (${shortInstant(verdict.builtAt)}).`;
      break;
  }
  return [
    `${head} ${why}`,
    `${tag} To run this checkout's code: stop that app (Ctrl-C in its terminal), then run: ${restartCommand(install)}`,
  ];
}

/**
 * One line per thing `node_modules` lacks; nothing when it matches or cannot be told. The names
 * come from local files (a lockfile key, a patch file's name), and each is cleaned of control
 * bytes before it reaches the terminal, as the status body's fields are (`cleanTerminalText`).
 */
export function describeInstall(install: InstallState, tag: string): string[] {
  const lines: string[] = [];
  if (install.lockfile.kind === 'mismatch') {
    const { count } = install.lockfile;
    const first = cleanTerminalText(install.lockfile.first);
    const differ = count === 1 ? '1 package differs' : `${count} packages differ`;
    lines.push(
      `${tag} node_modules does not match package-lock.json (${differ}, first ${first}): run npm install.`
    );
  }
  for (const patch of install.unpatched) {
    const packageDir = cleanTerminalText(patch.packageDir);
    const patchFile = cleanTerminalText(patch.patchFile);
    lines.push(
      `${tag} ${packageDir} is missing changes from ${patchFile} (the patch changed after the package was installed): run rm -rf ${packageDir} && npm install.`
    );
  }
  return lines;
}

/** After a failed build: the install step, when `node_modules` was behind; else null. */
export function describeBuildFailure(install: InstallState, tag: string): string | null {
  const step = installCommand(install);
  return step === null
    ? null
    : `${tag} the build failed, and node_modules does not match this checkout: run ${step}, then npm run app again.`;
}

/** A warning (never a refusal) when Node is older than `engines` asks; null otherwise. */
export function nodeWarning({
  version,
  engines,
  nvmrc,
  tag,
}: {
  version: string;
  engines: string | null;
  nvmrc: string | null;
  tag: string;
}): string | null {
  if (engines === null || !nodeIsBelow(version, engines)) return null;
  const tested = nvmrc === null ? '' : `; CI tests Node ${nvmrc}, from .nvmrc`;
  return (
    `${tag} this is Node ${version.replace(/^v/, '')}, older than this project needs ` +
    `(package.json engines: ${engines}${tested}). Starting anyway; if something fails, install a newer Node first.`
  );
}
