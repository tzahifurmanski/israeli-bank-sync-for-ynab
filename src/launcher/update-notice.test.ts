import { describe, expect, it } from '@jest/globals';
import type { InstallState } from './install-state.js';
import type { CheckoutFacts } from './update-notice.js';
import {
  describeBuildFailure,
  describeInstall,
  describeRunningApp,
  judgeRunningApp,
  nodeWarning,
  restartCommand,
} from './update-notice.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const BUILT_AT = '2026-11-28T08:30:00.000Z';
const BUILT_MS = Date.parse(BUILT_AT);
const URL = 'http://localhost:3141';
const TAG = '[app]';

const CLEAN: InstallState = { lockfile: { kind: 'match' }, unpatched: [] };
const LOCK_BEHIND: InstallState = {
  lockfile: { kind: 'mismatch', count: 3, first: 'node_modules/next' },
  unpatched: [],
};
const PATCH_BEHIND: InstallState = {
  lockfile: { kind: 'match' },
  unpatched: [
    {
      packageDir: 'node_modules/israeli-bank-scrapers',
      patchFile: 'patches/israeli-bank-scrapers+6.13.0.patch',
    },
  ],
};

describe('judgeRunningApp', () => {
  it('an app that reports no build stamp predates it: older than this checkout', () => {
    expect(judgeRunningApp(null, { commit: A, newestSourceMtimeMs: 0 })).toEqual({
      kind: 'no-stamp',
    });
  });

  it('a dev server compiles the checkout as it changes: never out of date', () => {
    expect(judgeRunningApp({ kind: 'dev' }, { commit: A, newestSourceMtimeMs: 1e15 })).toEqual({
      kind: 'dev',
    });
  });

  it('a build from another commit is named with both commits', () => {
    expect(
      judgeRunningApp(
        { kind: 'build', commit: A, builtAt: BUILT_AT },
        { commit: B, newestSourceMtimeMs: 0, watchedChangedSince: () => true }
      )
    ).toEqual({ kind: 'other-commit', running: A, checkout: B });
  });

  describe('another commit that may not change what the build is made of', () => {
    const asked: string[] = [];
    const facts = (answer: boolean | null): CheckoutFacts => ({
      commit: B,
      newestSourceMtimeMs: 0,
      watchedChangedSince: (commit) => {
        asked.push(commit);
        return answer;
      },
    });
    const running = { kind: 'build', commit: A, builtAt: BUILT_AT } as const;

    it('is current when no watched file changed since the build commit (a docs-only pull)', () => {
      asked.length = 0;

      expect(judgeRunningApp(running, facts(false))).toEqual({ kind: 'current' });
      expect(asked).toEqual([A]);
    });

    it('is out of date when git cannot tell (the commit is not in this clone)', () => {
      expect(judgeRunningApp(running, facts(null))).toEqual({
        kind: 'other-commit',
        running: A,
        checkout: B,
      });
    });

    it('is out of date when nothing can be asked', () => {
      expect(judgeRunningApp(running, { commit: B, newestSourceMtimeMs: 0 })).toEqual({
        kind: 'other-commit',
        running: A,
        checkout: B,
      });
    });

    it('never asks for the same commit', () => {
      asked.length = 0;

      judgeRunningApp({ kind: 'build', commit: B, builtAt: BUILT_AT }, facts(true));

      expect(asked).toEqual([]);
    });
  });

  it('a build from this commit is current, even when a file was touched since', () => {
    expect(
      judgeRunningApp(
        { kind: 'build', commit: A, builtAt: BUILT_AT },
        { commit: A, newestSourceMtimeMs: BUILT_MS + 60_000 }
      )
    ).toEqual({ kind: 'current' });
  });

  describe('without a commit on either side (a tarball, or git unavailable)', () => {
    it.each([
      ['the build has none', null, A],
      ['the checkout has none', A, null],
      ['neither has one', null, null],
    ])('%s: a source file newer than the build makes it out of date', (_name, built, now) => {
      expect(
        judgeRunningApp(
          { kind: 'build', commit: built, builtAt: BUILT_AT },
          { commit: now, newestSourceMtimeMs: BUILT_MS + 1 }
        )
      ).toEqual({ kind: 'changed-since', builtAt: BUILT_AT });
    });

    it('no source newer than the build is current', () => {
      expect(
        judgeRunningApp(
          { kind: 'build', commit: null, builtAt: BUILT_AT },
          { commit: null, newestSourceMtimeMs: BUILT_MS }
        )
      ).toEqual({ kind: 'current' });
    });
  });

  it('a checkout "commit" that is not a commit id is no commit', () => {
    expect(
      judgeRunningApp(
        { kind: 'build', commit: A, builtAt: BUILT_AT },
        { commit: 'HEAD', newestSourceMtimeMs: 0 }
      )
    ).toEqual({ kind: 'current' });
  });
});

describe('restartCommand', () => {
  it('is the forced rebuild when node_modules is fine', () => {
    expect(restartCommand(CLEAN)).toBe('npm run app -- --build');
  });

  it('installs first when node_modules is behind the lockfile', () => {
    expect(restartCommand(LOCK_BEHIND)).toBe('npm install && npm run app -- --build');
  });

  it('reinstalls a package whose patch changed (a plain npm install keeps the old patch)', () => {
    expect(restartCommand(PATCH_BEHIND)).toBe(
      'rm -rf node_modules/israeli-bank-scrapers && npm install && npm run app -- --build'
    );
    expect(
      restartCommand({ lockfile: LOCK_BEHIND.lockfile, unpatched: PATCH_BEHIND.unpatched })
    ).toBe('rm -rf node_modules/israeli-bank-scrapers && npm install && npm run app -- --build');
  });
});

describe('describeRunningApp', () => {
  it.each([[{ kind: 'current' } as const], [{ kind: 'dev' } as const]])(
    'says nothing for %p',
    (verdict) => {
      expect(describeRunningApp({ url: URL, verdict, install: CLEAN, tag: TAG })).toEqual([]);
    }
  );

  it('an app with no stamp: older than this checkout, then how to restart it', () => {
    expect(
      describeRunningApp({ url: URL, verdict: { kind: 'no-stamp' }, install: CLEAN, tag: TAG })
    ).toEqual([
      '[app] the app already running at http://localhost:3141 is out of date: it is older than this checkout (it does not say which version it was built from).',
      "[app] To run this checkout's code: stop that app (Ctrl-C in its terminal), then run: npm run app -- --build",
    ]);
  });

  it('another commit: both commits, short', () => {
    const [first] = describeRunningApp({
      url: URL,
      verdict: { kind: 'other-commit', running: A, checkout: B },
      install: CLEAN,
      tag: TAG,
    });
    expect(first).toBe(
      '[app] the app already running at http://localhost:3141 is out of date: it was built from commit aaaaaaaaaaaa, and this checkout is at bbbbbbbbbbbb.'
    );
  });

  it('files changed since the build: when it was built, in UTC', () => {
    const [first] = describeRunningApp({
      url: URL,
      verdict: { kind: 'changed-since', builtAt: BUILT_AT },
      install: CLEAN,
      tag: TAG,
    });
    expect(first).toBe(
      '[app] the app already running at http://localhost:3141 is out of date: files in this checkout changed after it was built (2026-11-28 08:30 UTC).'
    );
  });

  it('the restart line carries the install step when node_modules is behind too', () => {
    const lines = describeRunningApp({
      url: URL,
      verdict: { kind: 'no-stamp' },
      install: LOCK_BEHIND,
      tag: TAG,
    });
    expect(lines.at(-1)).toContain('then run: npm install && npm run app -- --build');
  });
});

describe('describeInstall', () => {
  it('nothing when node_modules matches, or when it cannot be told', () => {
    expect(describeInstall(CLEAN, TAG)).toEqual([]);
    expect(describeInstall({ lockfile: { kind: 'unknown' }, unpatched: [] }, TAG)).toEqual([]);
  });

  it('a lockfile mismatch: how many differ, the first, and npm install', () => {
    expect(describeInstall(LOCK_BEHIND, TAG)).toEqual([
      '[app] node_modules does not match package-lock.json (3 packages differ, first node_modules/next): run npm install.',
    ]);
    expect(
      describeInstall(
        { lockfile: { kind: 'mismatch', count: 1, first: 'node_modules/tsx' }, unpatched: [] },
        TAG
      )
    ).toEqual([
      '[app] node_modules does not match package-lock.json (1 package differs, first node_modules/tsx): run npm install.',
    ]);
  });

  it('strips control bytes from every printed name (they come from local files, printed to a terminal)', () => {
    const lines = describeInstall(
      {
        lockfile: { kind: 'mismatch', count: 1, first: 'node_modules/\x1b]0;x\x07evil\npkg' },
        unpatched: [
          { packageDir: 'node_modules/\x1b[31mred', patchFile: 'patches/\x1b[2Jp.patch' },
        ],
      },
      TAG
    );

    const controls = [...lines.join('')].filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code <= 0x1f || code === 0x7f;
    });
    expect(controls).toEqual([]);
    expect(lines[0]).toContain('first node_modules/]0;xevilpkg)');
    expect(lines[1]).toContain('node_modules/[31mred is missing changes from patches/[2Jp.patch');
    expect(
      restartCommand({
        lockfile: { kind: 'match' },
        unpatched: [{ packageDir: 'node_modules/\x1b[31mred', patchFile: 'patches/p.patch' }],
      })
    ).toBe('rm -rf node_modules/[31mred && npm install && npm run app -- --build');
  });

  it('a patch missing from its package: the package, the patch file, and the reinstall line', () => {
    expect(describeInstall(PATCH_BEHIND, TAG)).toEqual([
      '[app] node_modules/israeli-bank-scrapers is missing changes from patches/israeli-bank-scrapers+6.13.0.patch (the patch changed after the package was installed): run rm -rf node_modules/israeli-bank-scrapers && npm install.',
    ]);
  });
});

describe('describeBuildFailure', () => {
  it('is null when node_modules was fine: the build output says why', () => {
    expect(describeBuildFailure(CLEAN, TAG)).toBeNull();
  });

  it('points at the install step when node_modules was behind', () => {
    expect(describeBuildFailure(LOCK_BEHIND, TAG)).toBe(
      '[app] the build failed, and node_modules does not match this checkout: run npm install, then npm run app again.'
    );
    expect(describeBuildFailure(PATCH_BEHIND, TAG)).toContain(
      'run rm -rf node_modules/israeli-bank-scrapers && npm install, then npm run app again.'
    );
  });
});

describe('nodeWarning', () => {
  it('warns, never refuses, below the engines minimum, naming the version CI tests', () => {
    expect(nodeWarning({ version: 'v20.11.1', engines: '>=22.0.0', nvmrc: '26', tag: TAG })).toBe(
      '[app] this is Node 20.11.1, older than this project needs (package.json engines: >=22.0.0; CI tests Node 26, from .nvmrc). Starting anyway; if something fails, install a newer Node first.'
    );
  });

  it('without an .nvmrc the CI version is left out', () => {
    expect(nodeWarning({ version: '20.0.0', engines: '>=22.0.0', nvmrc: null, tag: TAG })).toBe(
      '[app] this is Node 20.0.0, older than this project needs (package.json engines: >=22.0.0). Starting anyway; if something fails, install a newer Node first.'
    );
  });

  it.each([
    ['at the minimum', '22.0.0', '>=22.0.0'],
    ['above it', '26.1.0', '>=22.0.0'],
    ['with no engines field', '18.0.0', null],
  ])('is null %s', (_name, version, engines) => {
    expect(nodeWarning({ version, engines, nvmrc: '26', tag: TAG })).toBeNull();
  });
});
