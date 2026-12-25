import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { transformWithOxc } from 'vite';
import { describe, expect, it } from 'vitest';
import nextConfig from '../../next.config';

/**
 * `src/sync` imports its siblings as `./x.js`, which webpack resolves only through an alias in
 * `web/next.config.ts`. A missing one breaks `next build` and `next dev` and no unit test that
 * resolves modules Vite's way, so this follows the imports the web app actually bundles.
 */

const WEB_SRC = path.resolve(__dirname, '..');
const SYNC = path.resolve(WEB_SRC, '../../src/sync');

/** Strip types with Vite's native transformer. Creating a TS program per file timed out under coverage. */
async function runtimeImports(file: string, needle?: string): Promise<string[]> {
  const source = readFileSync(file, 'utf8');
  if (needle !== undefined && !source.includes(needle)) return [];
  const { code } = await transformWithOxc(source, file, { sourcemap: false });
  // Include literal require() calls alongside static imports, re-exports and dynamic imports.
  const { importedFiles } = ts.preProcessFile(code, true, true);
  return importedFiles.map((entry) => entry.fileName);
}

function webAliases(): Record<string, string> {
  const hook = nextConfig.webpack as (
    c: unknown,
    o: unknown
  ) => { resolve: { alias: Record<string, string> } };
  return hook({ plugins: [] }, { isServer: false, webpack: {} }).resolve.alias;
}

/** The test compiles over 150 files: 4 to 6 seconds in CI, where the default limit is 5. */
const COMPILE_LIMIT_MS = 30_000;

describe('web/next.config.ts aliases', () => {
  it('follows the server notification import and skips the browser type-only import', async () => {
    const server = path.join(WEB_SRC, 'lib/notifications.ts');
    const browser = path.join(WEB_SRC, 'components/sync-notifications.tsx');
    expect(await runtimeImports(server)).toContain('@sync/notifications');
    expect(await runtimeImports(browser)).not.toContain('@sync/notifications');
  });

  it(
    'cover every .js import in the src/sync modules the web app bundles',
    async () => {
      const files = readdirSync(WEB_SRC, { recursive: true, encoding: 'utf8' })
        // `scenarios/` is the test harness: it drives the worker, which the app does not bundle.
        .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$|^scenarios\//.test(name));
      const imports = await Promise.all(
        files.map((name) => runtimeImports(path.join(WEB_SRC, name), '@sync/'))
      );
      const queue = imports
        .flat()
        .filter((from) => from.startsWith('@sync/'))
        .map((from) => path.join(SYNC, `${from.slice('@sync/'.length)}.ts`));
      const aliases = webAliases();
      const seen = new Set<string>();
      const missing = new Set<string>();

      for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
        if (seen.has(file) || !existsSync(file)) continue;
        seen.add(file);
        for (const from of await runtimeImports(file, '.js')) {
          if (!from.startsWith('.') || !from.endsWith('.js')) continue;
          const asWritten = path.resolve(path.dirname(file), from);
          if (!(asWritten in aliases)) missing.add(path.relative(SYNC, asWritten));
          queue.push(asWritten.replace(/\.js$/, '.ts'));
        }
      }

      expect(seen.size).toBeGreaterThan(20);
      expect([...missing]).toEqual([]);
    },
    COMPILE_LIMIT_MS
  );
});
