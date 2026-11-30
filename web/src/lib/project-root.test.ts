// @vitest-environment node
/**
 * `getProjectRoot()`: the directory carrying BOTH `package.json` and
 * `config/accounts.example.json`, found by walking up from the cwd (the dev server runs from
 * `web/` under `npm run dev:web`/`npm run app`, from the root under a plain `next dev`) or
 * named outright by `YNAB_SYNC_PROJECT_ROOT`. The old `cwd.endsWith('/web')` heuristic
 * returned ANY other cwd unchanged, so a wrong cwd silently read a non-existent
 * `config/accounts.json` and the dashboard showed "No accounts configured" with no error.
 */
import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { PRODUCT_NAME } from '@sync/product';
import { getCodeRoot, getProjectRoot, PROJECT_ROOT_ENV } from './project-root';

const ROOT = '/Users/me/israeli-bank-sync-for-ynab';

/** A fake fs in which ONLY `root` carries both markers. */
const markersAt =
  (root: string) =>
  (p: string): boolean =>
    p === path.join(root, 'package.json') ||
    p === path.join(root, 'config', 'accounts.example.json');

describe('getProjectRoot', () => {
  it.each([
    ['the project root itself', ROOT],
    ['the web workspace (npm run dev:web / next start)', path.join(ROOT, 'web')],
    ['a deeper nested cwd', path.join(ROOT, 'web', 'src', 'lib')],
    [
      'a sibling dir whose name merely contains "web" — the old suffix heuristic returned it unchanged',
      path.join(ROOT, 'webapp'),
    ],
  ])('walks up from %s to the directory carrying both markers', (_label, cwd) => {
    expect(getProjectRoot({ cwd: () => cwd, exists: markersAt(ROOT), env: {} })).toBe(ROOT);
  });

  it('a directory carrying only package.json (the web workspace has one) is not the root', () => {
    const exists = (p: string) =>
      markersAt(ROOT)(p) || p === path.join(ROOT, 'web', 'package.json');

    expect(getProjectRoot({ cwd: () => path.join(ROOT, 'web'), exists, env: {} })).toBe(ROOT);
  });

  it('throws, naming the cwd and the override, when no marked directory exists up to / — never falls open', () => {
    expect(() =>
      getProjectRoot({ cwd: () => '/tmp/elsewhere', exists: () => false, env: {} })
    ).toThrow(
      `Could not find the ${PRODUCT_NAME} project root above /tmp/elsewhere (looked for package.json + config/accounts.example.json); run from the repo or set YNAB_SYNC_PROJECT_ROOT`
    );
  });

  it('YNAB_SYNC_PROJECT_ROOT wins over the walk when it names a marked directory', () => {
    const env = { [PROJECT_ROOT_ENV]: '/srv/israeli-bank-sync-for-ynab' };

    expect(
      getProjectRoot({
        cwd: () => '/tmp/elsewhere',
        exists: markersAt('/srv/israeli-bank-sync-for-ynab'),
        env,
      })
    ).toBe('/srv/israeli-bank-sync-for-ynab');
  });

  it('rejects a YNAB_SYNC_PROJECT_ROOT that is not a marked directory instead of silently falling back to the walk', () => {
    const env = { [PROJECT_ROOT_ENV]: '/srv/wrong' };

    expect(() => getProjectRoot({ cwd: () => ROOT, exists: markersAt(ROOT), env })).toThrow(
      `YNAB_SYNC_PROJECT_ROOT="/srv/wrong" is not the ${PRODUCT_NAME} project root (no package.json + config/accounts.example.json there)`
    );
  });

  it('resolves a relative YNAB_SYNC_PROJECT_ROOT against the cwd — callers always get an absolute path', () => {
    const env = { [PROJECT_ROOT_ENV]: 'repo' };
    const exists = markersAt(path.join('/srv', 'repo'));

    expect(getProjectRoot({ cwd: () => '/srv', exists, env })).toBe('/srv/repo');
  });

  it('with the real fs and the real cwd (vitest runs from web/) resolves to the repository root', () => {
    const root = getProjectRoot();

    expect(existsSync(path.join(root, 'config', 'accounts.example.json'))).toBe(true);
    expect(path.basename(root)).not.toBe('web');
  });
});

describe('demo mode (DECISIONS #129)', () => {
  const DEMO_ROOT = '/tmp/ynab-sync-demo-abc';
  const markersAtBoth = (p: string): boolean => markersAt(ROOT)(p) || markersAt(DEMO_ROOT)(p);
  const cwd = (): string => path.join(ROOT, 'web');

  it('checks the data root against the checkout, every time', () => {
    const checks: Array<[string, string]> = [];
    const root = getProjectRoot({
      cwd,
      exists: markersAtBoth,
      env: { YNAB_SYNC_DEMO: '1', [PROJECT_ROOT_ENV]: DEMO_ROOT },
      assertDemoRoot: (r, code) => checks.push([r, code]),
    });
    expect(root).toBe(DEMO_ROOT);
    expect(checks).toEqual([[DEMO_ROOT, ROOT]]);
  });

  it('refuses (through the real check) a demo run on the checkout itself', () => {
    expect(() =>
      getProjectRoot({ cwd, exists: markersAt(ROOT), env: { YNAB_SYNC_DEMO: '1' } })
    ).toThrow('demo mode');
  });

  it('runs no demo check when the switch is off', () => {
    const checks: string[] = [];
    getProjectRoot({
      cwd,
      exists: markersAtBoth,
      env: { YNAB_SYNC_DEMO: '0', [PROJECT_ROOT_ENV]: DEMO_ROOT },
      assertDemoRoot: (r) => checks.push(r),
    });
    expect(checks).toEqual([]);
  });

  it('takes the worker code from the checkout, never the temporary data root', () => {
    expect(
      getCodeRoot({
        cwd,
        exists: markersAtBoth,
        env: { YNAB_SYNC_DEMO: '1', [PROJECT_ROOT_ENV]: DEMO_ROOT },
      })
    ).toBe(ROOT);
  });

  it('is the project root itself outside demo mode, as before', () => {
    expect(
      getCodeRoot({ cwd, exists: markersAtBoth, env: { [PROJECT_ROOT_ENV]: DEMO_ROOT } })
    ).toBe(DEMO_ROOT);
  });
});
