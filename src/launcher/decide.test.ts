import { shouldRebuild } from './decide.js';

describe('shouldRebuild', () => {
  it('rebuilds on first run (no BUILD_ID yet)', () => {
    expect(
      shouldRebuild({
        buildIdMtimeMs: null,
        newestSourceMtimeMs: 100,
        forceBuild: false,
      })
    ).toEqual({ rebuild: true, reason: 'first build' });
  });

  it('rebuilds when --build is passed, even if the build looks fresh', () => {
    expect(
      shouldRebuild({
        buildIdMtimeMs: 500,
        newestSourceMtimeMs: 100,
        forceBuild: true,
      })
    ).toEqual({ rebuild: true, reason: '--build' });
  });

  it('rebuilds when a source is newer than the build', () => {
    expect(
      shouldRebuild({
        buildIdMtimeMs: 100,
        newestSourceMtimeMs: 200,
        forceBuild: false,
      })
    ).toEqual({ rebuild: true, reason: 'sources changed' });
  });

  it('does not rebuild when the build is at least as new as every source', () => {
    expect(
      shouldRebuild({
        buildIdMtimeMs: 200,
        newestSourceMtimeMs: 200,
        forceBuild: false,
      })
    ).toEqual({ rebuild: false, reason: null });
  });

  it('does not rebuild when the build is strictly newer than every source', () => {
    expect(
      shouldRebuild({
        buildIdMtimeMs: 300,
        newestSourceMtimeMs: 200,
        forceBuild: false,
      })
    ).toEqual({ rebuild: false, reason: null });
  });

  it('prioritizes "first build" over "--build" when both apply', () => {
    expect(
      shouldRebuild({
        buildIdMtimeMs: null,
        newestSourceMtimeMs: 100,
        forceBuild: true,
      })
    ).toEqual({ rebuild: true, reason: 'first build' });
  });

  it('prioritizes "--build" over "sources changed" when both apply', () => {
    expect(
      shouldRebuild({
        buildIdMtimeMs: 50,
        newestSourceMtimeMs: 200,
        forceBuild: true,
      })
    ).toEqual({ rebuild: true, reason: '--build' });
  });
});
