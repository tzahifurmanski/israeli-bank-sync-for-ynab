/**
 * The checkout's commit for the build stamp (DECISIONS #140): `web/next.config.ts` records it when
 * it builds, and `npm run app` reads it again to compare with the app already running. One
 * definition, so the two never disagree on what "this checkout's commit" means. And, for the
 * launcher, whether the files a build depends on changed between two commits, so a commit that
 * touches none of them (documentation, say) does not make a running app out of date.
 *
 * Imports only Node's own modules, on purpose: `web/next.config.ts` loads this file through
 * Next's config loader, which cannot follow this repository's `.js` import specifiers.
 */
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';

/** One git call should take milliseconds; a hung one must not hold a build or a launch. */
export const GIT_TIMEOUT_MS = 5000;

/** A git call's exit status (null: git missing, timed out or killed) and its standard output. */
export interface GitResult {
  status: number | null;
  stdout: string;
}

export type GitRunner = (
  args: readonly string[],
  options: { cwd: string; timeoutMs: number }
) => GitResult;

/**
 * A full git object name, as `isCommitId` (`src/sync/build-stamp.ts`) checks it. Repeated here
 * because this file may import nothing relative; a commit reaches `pathsChangedBetween` from a
 * local HTTP answer, so it is checked again before git sees it.
 */
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * The environment git runs in: the caller's, without any `GIT_` variable. A `GIT_DIR` or
 * `GIT_WORK_TREE` left by a hook or a wrapper would make git describe another repository.
 */
export function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const name of Object.keys(copy)) {
    if (name.startsWith('GIT_')) delete copy[name];
  }
  return copy;
}

/** argv only, never a shell string; bounded, and killed at the bound. */
const runGit: GitRunner = (args, { cwd, timeoutMs }) => {
  const result = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: gitEnv(process.env),
  });
  return { status: result.error === undefined ? result.status : null, stdout: result.stdout };
};

function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    // silent-ok: a path that cannot be resolved is not the same path; no commit is shown.
    return false;
  }
}

/**
 * What git prints for `HEAD` in `rootDir`, or `null` when that cannot be told: no git, not a
 * repository (a tarball), no commit yet, a timeout, or `rootDir` not the top of its own
 * repository (a tarball unpacked inside some other repository, whose commit is not this
 * checkout's). The caller checks that the answer is a commit id (`isCommitId`,
 * `src/sync/build-stamp.ts`).
 */
export function gitHead(rootDir: string, run: GitRunner = runGit): string | null {
  const { status, stdout } = run(['rev-parse', '--show-toplevel', 'HEAD'], {
    cwd: rootDir,
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (status !== 0) return null;
  const [topLevel = '', head = ''] = stdout.split('\n').map((line) => line.trim());
  if (topLevel === '' || head === '') return null;
  return samePath(topLevel, rootDir) ? head : null;
}

/**
 * Whether any of `paths` (relative to `rootDir`) differs between commits `from` and `to`, or `null`
 * when git cannot tell: an argument that is not a full object id (it is never handed to git), a
 * commit this clone does not have (a shallow clone, another fork), no paths, or git failing. The
 * caller treats `null` as changed. Both commits are checked to exist first, and the diff takes
 * them after `--end-of-options`.
 */
export function pathsChangedBetween(
  rootDir: string,
  from: string,
  to: string,
  paths: readonly string[],
  run: GitRunner = runGit
): boolean | null {
  if (!OBJECT_ID.test(from) || !OBJECT_ID.test(to) || paths.length === 0) return null;
  const options = { cwd: rootDir, timeoutMs: GIT_TIMEOUT_MS };
  for (const commit of [from, to]) {
    if (run(['cat-file', '-e', `${commit}^{commit}`], options).status !== 0) return null;
  }
  const { status } = run(
    ['diff', '--quiet', '--end-of-options', from, to, '--', ...paths],
    options
  );
  if (status === 0) return false;
  return status === 1 ? true : null;
}
