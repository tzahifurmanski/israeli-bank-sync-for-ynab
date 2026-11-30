import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILD_STAMP_GLOBAL, buildStampDefinitions, parseBuildStamp } from '@sync/build-stamp';
import { gitHead } from '../../../src/launcher/git-head';
import nextConfig from '../../next.config';
import { serverBuildStamp } from './app-build';

/**
 * The build stamp from both ends (DECISIONS #140): `web/next.config.ts` defines it when webpack
 * compiles the server, and `serverBuildStamp` reads it back. In a test nothing defines it, which
 * is what the stubbed global stands in for.
 */

const STAMP = { kind: 'build', commit: 'a'.repeat(40), builtAt: '2026-11-28T08:30:00.000Z' };

/** What DefinePlugin pastes in for the global: a string literal, here evaluated. */
function definedValue(stamp: unknown): string {
  const code = buildStampDefinitions(parseBuildStamp(stamp) ?? { kind: 'dev' })[BUILD_STAMP_GLOBAL];
  return JSON.parse(code ?? '""') as string;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('serverBuildStamp', () => {
  it('is null when nothing defined the stamp (a test, never a build of this config)', () => {
    expect(serverBuildStamp()).toBeNull();
  });

  it('reads back the stamp the build defined', () => {
    vi.stubGlobal(BUILD_STAMP_GLOBAL, definedValue(STAMP));

    expect(serverBuildStamp()).toEqual(STAMP);
  });

  it("reads a dev server's stamp", () => {
    vi.stubGlobal(BUILD_STAMP_GLOBAL, definedValue({ kind: 'dev' }));

    expect(serverBuildStamp()).toEqual({ kind: 'dev' });
  });

  it.each([['not JSON'], [JSON.stringify({ kind: 'release' })], [42]])(
    'is null for a defined value it cannot read (%p)',
    (value) => {
      vi.stubGlobal(BUILD_STAMP_GLOBAL, value);

      expect(serverBuildStamp()).toBeNull();
    }
  );
});

describe('web/next.config.ts defines the stamp for the server compile', () => {
  class FakeDefinePlugin {
    constructor(readonly definitions: Record<string, string>) {}
  }

  /** Run the config's webpack hook on a minimal config (Next types it as `any`). */
  function runHook(options: Record<string, unknown>): unknown[] {
    const config: Record<string, unknown> = { resolve: { alias: {} }, plugins: [] };
    const hook = nextConfig.webpack as (c: never, o: never) => { plugins?: unknown[] };
    return (
      hook(config as never, { webpack: { DefinePlugin: FakeDefinePlugin }, ...options } as never)
        .plugins ?? []
    );
  }

  function definedStamp(plugins: unknown[]): unknown {
    const plugin = plugins.find((p): p is FakeDefinePlugin => p instanceof FakeDefinePlugin);
    const code = plugin?.definitions[BUILD_STAMP_GLOBAL];
    return code === undefined ? undefined : JSON.parse(JSON.parse(code) as string);
  }

  it('a production server build: this checkout’s commit and the time it started', () => {
    const before = Date.now();
    const stamp = definedStamp(runHook({ isServer: true, dev: false, nextRuntime: 'nodejs' }));

    expect(stamp).toMatchObject({
      kind: 'build',
      commit: gitHead(path.resolve(__dirname, '../../..')),
    });
    const builtAt = Date.parse((stamp as { builtAt: string }).builtAt);
    expect(builtAt).toBeGreaterThanOrEqual(before - 1000);
    expect(builtAt).toBeLessThanOrEqual(Date.now());
  });

  it('every server compile of one build gets the same stamp', () => {
    const first = definedStamp(runHook({ isServer: true, dev: false, nextRuntime: 'nodejs' }));
    const edge = definedStamp(runHook({ isServer: true, dev: false, nextRuntime: 'edge' }));

    expect(edge).toEqual(first);
  });

  it('a dev server compile: a dev stamp', () => {
    expect(definedStamp(runHook({ isServer: true, dev: true, nextRuntime: 'nodejs' }))).toEqual({
      kind: 'dev',
    });
  });

  it('the client compile gets none: no page reads it', () => {
    expect(definedStamp(runHook({ isServer: false, dev: false }))).toBeUndefined();
  });
});
