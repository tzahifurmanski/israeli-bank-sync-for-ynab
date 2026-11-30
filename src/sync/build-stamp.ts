/**
 * The web build's identity (DECISIONS #140): the commit a build was made from and when, or that
 * the server is `next dev`. `web/next.config.ts` makes the stamp when webpack compiles the server
 * and inlines it as one global (`BUILD_STAMP_GLOBAL`); `GET /api/credentials/status` returns it as
 * `build` (`web/src/lib/app-build.ts`); `npm run app` compares it with the checkout it runs from
 * and says when the app already running is out of date (`src/launcher/update-notice.ts`).
 *
 * This file imports nothing, on purpose: `web/next.config.ts` loads it through Next's config
 * loader, which cannot follow this repository's `.js` import specifiers.
 */

/** A production build's commit (null: the checkout had no git, e.g. a tarball) and time, or a dev server. */
export type BuildStamp =
  { kind: 'build'; commit: string | null; builtAt: string } | { kind: 'dev' };

/**
 * The identifier the build defines (webpack `DefinePlugin`) and the server reads. A global, not an
 * environment variable: nothing at run time can set it, and `next dev` (which defines a dev stamp)
 * and a test (which defines none) are told apart from a build by the stamp itself.
 */
export const BUILD_STAMP_GLOBAL = '__YNAB_SYNC_BUILD_STAMP__';

/** A full git object name: 40 hex digits (SHA-1), or 64 (SHA-256). Lower case, as git prints it. */
const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** An instant as `Date.prototype.toISOString` writes it, milliseconds optional, always UTC. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

export function isCommitId(value: unknown): value is string {
  return typeof value === 'string' && COMMIT_ID.test(value);
}

function isInstant(value: unknown): value is string {
  return typeof value === 'string' && ISO_INSTANT.test(value) && Number.isFinite(Date.parse(value));
}

/** The stamp for a build made now from `commit` (anything that is not a commit id is none). */
export function makeBuildStamp({
  dev,
  commit,
  now,
}: {
  dev: boolean;
  commit: string | null;
  now: number;
}): BuildStamp {
  if (dev) return { kind: 'dev' };
  return {
    kind: 'build',
    commit: isCommitId(commit) ? commit : null,
    builtAt: new Date(now).toISOString(),
  };
}

/**
 * A stamp read back, narrowed and never cast: from the server's own inlined JSON, or from a status
 * body on a port anything may answer. Only the known fields are kept, and each is checked (a
 * commit id, a UTC instant), so a value from it is safe to print. Anything else is `null`.
 */
export function parseBuildStamp(value: unknown): BuildStamp | null {
  if (value === null || typeof value !== 'object') return null;
  const kind = 'kind' in value ? value.kind : undefined;
  if (kind === 'dev') return { kind: 'dev' };
  if (kind !== 'build') return null;
  const commit = 'commit' in value ? value.commit : undefined;
  const builtAt = 'builtAt' in value ? value.builtAt : undefined;
  if (commit !== null && !isCommitId(commit)) return null;
  if (!isInstant(builtAt)) return null;
  return { kind: 'build', commit, builtAt };
}

/**
 * The `DefinePlugin` definitions that inline `stamp`: the value is code, so it is the stamp's JSON
 * as a string literal, which the server parses back with `parseBuildStamp`.
 */
export function buildStampDefinitions(stamp: BuildStamp): Record<string, string> {
  return { [BUILD_STAMP_GLOBAL]: JSON.stringify(JSON.stringify(stamp)) };
}
