import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import nextConfig from '../../next.config';

/**
 * webpack's persistent build cache treats `node_modules` as immutable per package version
 * (`snapshot.managedPaths`). patch-package rewrites files there WITHOUT changing a version,
 * so a changed patch was invisible to the cache: on 2026-11-14 the live app's rebuild kept the
 * pre-#184 copy of the OneZero cert module (no `ONE_ZERO_USER_AGENT`) and every in-app code
 * request failed with `Invalid value "undefined" for header "User-Agent"`. Every patch file is
 * therefore a build dependency of the cache: a changed patch invalidates it.
 */
const PATCHES_DIR = path.resolve(__dirname, '../../../patches');

/** Run the config's webpack hook on a minimal config (Next types it as `any`). */
function runHook(cache: unknown): { cache?: unknown } {
  const config: Record<string, unknown> = { resolve: { alias: {} }, cache };
  const hook = nextConfig.webpack as (c: never, o: never) => unknown;
  return hook(config as never, { nextRuntime: 'nodejs' } as never) as { cache?: unknown };
}

describe('build cache follows the patch files (web/next.config.ts)', () => {
  const patchFiles = readdirSync(PATCHES_DIR)
    .filter((name) => name.endsWith('.patch'))
    .map((name) => path.join(PATCHES_DIR, name));

  it('the repository has patch files to cover (the test is not vacuous)', () => {
    expect(patchFiles.length).toBeGreaterThan(0);
  });

  it('lists every patch file as a build dependency of the filesystem cache, keeping the others', () => {
    const result = runHook({
      type: 'filesystem',
      buildDependencies: { config: ['/somewhere/next.config.js'] },
    });

    const deps = (result.cache as { buildDependencies: Record<string, string[]> })
      .buildDependencies;
    expect(deps.config).toEqual(['/somewhere/next.config.js']);
    const listed = Object.values(deps).flat();
    for (const file of patchFiles) expect(listed).toContain(file);
  });

  it('leaves a memory cache (or no cache) alone', () => {
    expect(runHook({ type: 'memory' }).cache).toEqual({ type: 'memory' });
    expect(runHook(false).cache).toBe(false);
  });
});
