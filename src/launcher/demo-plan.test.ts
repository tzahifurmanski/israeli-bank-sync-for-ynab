import { describe, expect, it } from '@jest/globals';
import {
  decideDemoBuild,
  demoBuildEnv,
  demoServerEnv,
  DEMO_STAGGER_MS,
  descendantPids,
  parseProcessRows,
  type DemoBuildInput,
} from './demo-plan.js';

const input = (overrides: Partial<DemoBuildInput> = {}): DemoBuildInput => ({
  buildIdMtimeMs: 2_000,
  newestSourceMtimeMs: 1_000,
  forceBuild: false,
  hasDemoSupport: true,
  portStates: [],
  ...overrides,
});

describe('decideDemoBuild', () => {
  it('builds when there is no build', () => {
    expect(decideDemoBuild(input({ buildIdMtimeMs: null }))).toEqual({
      action: 'build',
      reason: 'no web build yet',
    });
  });

  it('uses a fresh build silently', () => {
    expect(decideDemoBuild(input())).toEqual({ action: 'use', notice: null });
  });

  it('uses a stale build, says so in one line, and says how to rebuild', () => {
    const decision = decideDemoBuild(input({ newestSourceMtimeMs: 3_000 }));
    expect(decision.action).toBe('use');
    expect(decision.action === 'use' && decision.notice).toContain('npm run demo -- --build');
  });

  it('refuses a build without demo support rather than run on it', () => {
    const decision = decideDemoBuild(input({ hasDemoSupport: false }));
    expect(decision.action).toBe('refuse');
    expect(decision.action === 'refuse' && decision.message).toContain('no demo support');
  });

  it('rebuilds on --build when nothing from this checkout seems to serve the build', () => {
    expect(
      decideDemoBuild(
        input({
          forceBuild: true,
          hasDemoSupport: false,
          portStates: [
            { port: 3141, state: { kind: 'free' } },
            { port: 3151, state: { kind: 'foreign' } },
          ],
        })
      )
    ).toEqual({ action: 'build', reason: '--build' });
  });

  it.each([[{ kind: 'this-app', status: 'ready' } as const], [{ kind: 'slow' } as const]])(
    'refuses --build while port 3141 answers as %j, naming what it cannot see',
    (state) => {
      const decision = decideDemoBuild(
        input({
          forceBuild: true,
          portStates: [
            { port: 3141, state },
            { port: 3151, state: { kind: 'free' } },
          ],
        })
      );
      expect(decision.action).toBe('refuse');
      const message = decision.action === 'refuse' ? decision.message : '';
      expect(message).toContain('port 3141');
      expect(message).toContain('any other port cannot be detected');
      expect(message).toContain('3141 and 3151');
    }
  );
});

describe('demoServerEnv', () => {
  const parent = {
    PATH: '/bin',
    HOME: '/home/a',
    TMPDIR: '/tmp/a',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C',
    YNAB_SYNC_TEST_YNAB_BASE_URL: 'http://127.0.0.1:1',
    YNAB_TOKEN_REF: 'op://v/i/f',
    YNAB_SYNC_OP_VAULT: 'Real',
    ISRAELI_BANKS_SHOW_BROWSER: 'true',
    YNAB_BUDGET_ID: 'real-budget',
    NEXT_PUBLIC_REAL_SYNC: '0',
    NODE_OPTIONS: '--require /evil.js',
    YNAB_SYNC_ONEZERO_CLIENT_PEM: '/secure/onezero.pem',
    SECRET_THING: 'x',
    UNSET: undefined,
  };

  it('passes only the allow-list, and sets the demo’s own variables', () => {
    expect(
      demoServerEnv(parent, { root: '/tmp/a/ynab-sync-demo-1', ynabBaseUrl: 'http://127.0.0.1:9' })
    ).toEqual({
      PATH: '/bin',
      HOME: '/home/a',
      TMPDIR: '/tmp/a',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C',
      YNAB_SYNC_DEMO: '1',
      YNAB_SYNC_DEMO_YNAB_URL: 'http://127.0.0.1:9',
      YNAB_SYNC_PROJECT_ROOT: '/tmp/a/ynab-sync-demo-1',
      YNAB_SYNC_FAKE_CREDENTIALS: '1',
      SYNC_STAGGER_MS: String(DEMO_STAGGER_MS),
      NEXT_TELEMETRY_DISABLED: '1',
    });
  });

  it('takes a stagger', () => {
    expect(demoServerEnv({}, { root: 'r', ynabBaseUrl: 'u', staggerMs: 5 }).SYNC_STAGGER_MS).toBe(
      '5'
    );
  });
});

describe('demoBuildEnv', () => {
  it('is the launcher’s own, minus what would change the build, with no telemetry', () => {
    expect(
      demoBuildEnv({ PATH: '/bin', NEXT_PUBLIC_REAL_SYNC: '0', NEXT_DIST_DIR: '.x', U: undefined })
    ).toEqual({ PATH: '/bin', NEXT_TELEMETRY_DISABLED: '1' });
  });
});

describe('process trees', () => {
  const rows = parseProcessRows(' 10 1\n 11 10\n12 11\n13 10\n 99 1\nnot a row\n 14 99\n');

  it('parses ps rows and skips the rest', () => {
    expect(rows).toHaveLength(6);
    expect(rows[0]).toEqual({ pid: 10, ppid: 1 });
  });

  it('finds every descendant, not the root, not a stranger', () => {
    expect(descendantPids(rows, 10).sort()).toEqual([11, 12, 13]);
    expect(descendantPids(rows, 12)).toEqual([]);
    expect(descendantPids([...rows, { pid: 10, ppid: 12 }], 10).sort()).toEqual([11, 12, 13]);
  });
});
