/**
 * The web build both launchers start (`scripts/app.ts` and `scripts/demo.ts`): how it is made,
 * and which source files make it stale. One definition, so the app and the demo judge a build
 * the same way. The rebuild decision itself is `shouldRebuild` (`./decide.ts`).
 */
import { join } from 'path';

/** `npm` arguments that build the web workspace: `next build --webpack` (`web/package.json`). */
export const WEB_BUILD_NPM_ARGS: readonly string[] = ['run', 'build', '--workspace=web'];

/**
 * What a build depends on, relative to the checkout: the one list. Besides the sources: the
 * lockfile, the record npm writes of what it installed (`npm ci` rewrites it and never
 * `package-lock.json`), the patch files (they change the bundled scraper code) and `.nvmrc`
 * (DECISIONS #140). Forward slashes: they are also git pathspecs, which tell `npm run app` whether
 * a commit since the running app's build touched any of them (`./running-app.ts`).
 */
export const WATCHED_PATHS: readonly string[] = [
  'web/src',
  'web/next.config.ts',
  'web/package.json',
  'web/tsconfig.json',
  'web/postcss.config.mjs',
  'src',
  'mcp-servers/israeli-banks/src',
  'mcp-servers/ynab/src',
  'package-lock.json',
  'node_modules/.package-lock.json',
  'patches',
  '.nvmrc',
];

/**
 * `WATCHED_PATHS` under `rootDir`: the roots scanned for "did anything relevant change since the
 * last build", and, in a checkout without git, since the running app was built
 * (`./update-notice.ts`).
 */
export function watchedSourceRoots(rootDir: string): string[] {
  return WATCHED_PATHS.map((relative) => join(rootDir, ...relative.split('/')));
}
