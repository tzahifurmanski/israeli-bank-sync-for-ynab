import { parseBuildStamp, type BuildStamp } from '@sync/build-stamp';

/**
 * The stamp `web/next.config.ts` inlines when webpack compiles the server (webpack's DefinePlugin replaces
 * the identifier below with a string literal; `BUILD_STAMP_GLOBAL` in `src/sync/build-stamp.ts`
 * names it). Undefined where nothing defined it: in a test, and in no build of this config.
 */
declare const __YNAB_SYNC_BUILD_STAMP__: unknown;

/**
 * Which build this server runs (DECISIONS #140): the commit and time it was built from, or that it
 * is `next dev`. `GET /api/credentials/status` returns it as `build` so `npm run app` can tell an
 * app from an older checkout. Null only where no build defined it.
 */
export function serverBuildStamp(): BuildStamp | null {
  if (typeof __YNAB_SYNC_BUILD_STAMP__ !== 'string') return null;
  try {
    return parseBuildStamp(JSON.parse(__YNAB_SYNC_BUILD_STAMP__));
  } catch {
    // silent-ok: a build with no stamp is shown as unknown.
    return null;
  }
}
