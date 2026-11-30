import { describe, expect, it } from '@jest/globals';
import { WATCHED_PATHS, WEB_BUILD_NPM_ARGS, watchedSourceRoots } from './build-freshness.js';

describe('the shared web build', () => {
  it('is the web workspace build script (next build --webpack)', () => {
    expect(WEB_BUILD_NPM_ARGS).toEqual(['run', 'build', '--workspace=web']);
  });

  it('watches the web app, the shared code, the MCP clients, the dependencies and Node', () => {
    expect(watchedSourceRoots('/r')).toEqual([
      '/r/web/src',
      '/r/web/next.config.ts',
      '/r/web/package.json',
      '/r/web/tsconfig.json',
      '/r/web/postcss.config.mjs',
      '/r/src',
      '/r/mcp-servers/israeli-banks/src',
      '/r/mcp-servers/ynab/src',
      '/r/package-lock.json',
      // What is installed: `npm ci` rewrites this and never package-lock.json (measured), so a
      // build made before an install is stale after it (DECISIONS #140).
      '/r/node_modules/.package-lock.json',
      // A changed patch changes the bundled scraper code (DECISIONS #93, #140).
      '/r/patches',
      // The Node version the project asks for (DECISIONS #140).
      '/r/.nvmrc',
    ]);
  });

  it('is one list: the same paths, relative to the checkout, for git (DECISIONS #140)', () => {
    expect(WATCHED_PATHS.map((relative) => `/r/${relative}`)).toEqual(watchedSourceRoots('/r'));
    // git pathspecs: forward slashes, no leading slash, nothing outside the checkout.
    for (const relative of WATCHED_PATHS) expect(relative).toMatch(/^[\w.][\w./-]*$/);
  });
});
