import { describe, expect, it } from '@jest/globals';
import {
  BUILD_STAMP_GLOBAL,
  buildStampDefinitions,
  isCommitId,
  makeBuildStamp,
  parseBuildStamp,
} from './build-stamp.js';

const COMMIT = 'a'.repeat(40);
const BUILT_AT = '2026-11-28T08:30:00.000Z';

describe('isCommitId', () => {
  it.each([
    ['a SHA-1 object name', COMMIT, true],
    ['a SHA-256 object name', 'b'.repeat(64), true],
    ['a short commit', 'abc1234', false],
    ['upper-case hex', 'A'.repeat(40), false],
    ['a commit with a trailing newline', `${COMMIT}\n`, false],
    ['an ANSI escape', `\x1b[31m${'a'.repeat(35)}`, false],
    ['not a string', 7, false],
  ])('%s → %p', (_name, value, expected) => {
    expect(isCommitId(value)).toBe(expected);
  });
});

describe('makeBuildStamp', () => {
  it('a production build records its commit and when it was made', () => {
    expect(makeBuildStamp({ dev: false, commit: COMMIT, now: Date.parse(BUILT_AT) })).toEqual({
      kind: 'build',
      commit: COMMIT,
      builtAt: BUILT_AT,
    });
  });

  it('a checkout without git (a tarball) still records when the build was made', () => {
    expect(makeBuildStamp({ dev: false, commit: null, now: Date.parse(BUILT_AT) })).toEqual({
      kind: 'build',
      commit: null,
      builtAt: BUILT_AT,
    });
  });

  it('anything git said that is not a commit id is recorded as no commit', () => {
    expect(makeBuildStamp({ dev: false, commit: 'HEAD', now: 0 })).toEqual({
      kind: 'build',
      commit: null,
      builtAt: '1970-01-01T00:00:00.000Z',
    });
  });

  it('a dev server is marked as one: it compiles the checkout as it changes', () => {
    expect(makeBuildStamp({ dev: true, commit: COMMIT, now: 0 })).toEqual({ kind: 'dev' });
  });
});

describe('parseBuildStamp', () => {
  it.each([
    [{ kind: 'build', commit: COMMIT, builtAt: BUILT_AT }],
    [{ kind: 'build', commit: null, builtAt: BUILT_AT }],
    [{ kind: 'build', commit: COMMIT, builtAt: '2026-11-28T08:30:00Z' }],
    [{ kind: 'dev' }],
  ])('reads %p back unchanged', (stamp) => {
    expect(parseBuildStamp(stamp)).toEqual(stamp);
  });

  it('keeps only the known fields (the other end of the port is unauthenticated)', () => {
    expect(
      parseBuildStamp({ kind: 'build', commit: COMMIT, builtAt: BUILT_AT, extra: 'x' })
    ).toEqual({ kind: 'build', commit: COMMIT, builtAt: BUILT_AT });
    expect(parseBuildStamp({ kind: 'dev', commit: COMMIT })).toEqual({ kind: 'dev' });
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', 'build'],
    ['an object with no kind', { commit: COMMIT, builtAt: BUILT_AT }],
    ['an unknown kind', { kind: 'release', commit: COMMIT, builtAt: BUILT_AT }],
    ['no commit field', { kind: 'build', builtAt: BUILT_AT }],
    ['a commit that is not an id', { kind: 'build', commit: 'main', builtAt: BUILT_AT }],
    [
      'a commit with control bytes',
      { kind: 'build', commit: `\x1b]0;x${COMMIT}`, builtAt: BUILT_AT },
    ],
    ['no builtAt', { kind: 'build', commit: COMMIT }],
    ['a builtAt that is not an instant', { kind: 'build', commit: COMMIT, builtAt: 'yesterday' }],
    [
      'a builtAt with a zone offset',
      { kind: 'build', commit: COMMIT, builtAt: '2026-11-28T10:30:00+02:00' },
    ],
    ['an impossible date', { kind: 'build', commit: COMMIT, builtAt: '2026-13-45T08:30:00Z' }],
  ])('%s is no stamp', (_name, value) => {
    expect(parseBuildStamp(value)).toBeNull();
  });
});

describe('buildStampDefinitions', () => {
  it('defines one global as a string literal holding the stamp as JSON', () => {
    const stamp = { kind: 'build', commit: COMMIT, builtAt: BUILT_AT } as const;
    const definitions = buildStampDefinitions(stamp);

    expect(Object.keys(definitions)).toEqual([BUILD_STAMP_GLOBAL]);
    // webpack's DefinePlugin pastes the value in as code: it must parse as a string literal,
    // and that string must parse as the stamp.
    const literal: unknown = JSON.parse(definitions[BUILD_STAMP_GLOBAL] ?? '');
    expect(typeof literal).toBe('string');
    expect(parseBuildStamp(JSON.parse(String(literal)))).toEqual(stamp);
  });

  it('the global is a namespaced identifier, never an environment variable', () => {
    expect(BUILD_STAMP_GLOBAL).toBe('__YNAB_SYNC_BUILD_STAMP__');
  });
});
