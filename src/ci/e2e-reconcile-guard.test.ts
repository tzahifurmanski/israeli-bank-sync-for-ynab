import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';

/**
 * No e2e spec may let the dashboard reach the real YNAB API.
 *
 * Every dashboard load calls `GET /api/reconcile`, which reads YNAB's accounts with the app's
 * token; the e2e server's token is fake, so an unstubbed call would go to the real API (tests
 * never do). `blockRealSync` (web/e2e/block-real-sync.ts) stubs the reconcile routes, and
 * `seedRealSyncAccounts` (web/e2e/realsync-fixtures.ts) arms it for the realsync specs. So a spec
 * that opens a browser page must arm one of them, except `demo.spec.ts`, whose stand-in YNAB
 * serves its own accounts. A spec that never takes the `page` fixture (the host guard talks to
 * the server over Node's `http`) loads no dashboard.
 *
 * Pure fs. Repo root = `process.cwd()`. Run via
 * `npm run test:sync -- src/ci/e2e-reconcile-guard.test.ts`.
 */

const E2E_DIR = path.join(process.cwd(), 'web', 'e2e');
const DEMO_SPEC = 'demo.spec.ts';

const ARMS = /\b(?:blockRealSync|seedRealSyncAccounts)\(/;
/** The `page` fixture taken from a test callback's destructured argument. */
const TAKES_PAGE = /\{[^{}]*\bpage\b[^{}]*\}\s*\)\s*=>/;

/** Why a spec's source is unsafe, or null. */
function reconcileGuardProblem(name: string, source: string): string | null {
  if (name === DEMO_SPEC) return null;
  if (!TAKES_PAGE.test(source)) return null;
  return ARMS.test(source) ? null : `${name} opens a page without arming the reconcile stubs`;
}

const specs = fs
  .readdirSync(E2E_DIR)
  .filter((name) => name.endsWith('.spec.ts'))
  .sort();

describe('every e2e spec that opens a page arms the reconcile stubs', () => {
  it('recognises an unarmed spec, an armed one and the demo (the sweep is not vacuous)', () => {
    const unarmed = "test('x', async ({ page }) => {\n  await page.goto('/');\n});";
    expect(reconcileGuardProblem('x.spec.ts', unarmed)).not.toBeNull();
    expect(reconcileGuardProblem('x.spec.ts', `seedRealSyncAccounts({});\n${unarmed}`)).toBeNull();
    expect(
      reconcileGuardProblem(
        'x.spec.ts',
        `test.beforeEach(async ({ page }) => {\n await blockRealSync(page);\n});\n${unarmed}`
      )
    ).toBeNull();
    expect(reconcileGuardProblem(DEMO_SPEC, unarmed)).toBeNull();
    expect(reconcileGuardProblem('y.spec.ts', "test('x', async ({ baseURL }) => {});")).toBeNull();
  });

  it('finds the specs', () => {
    expect(specs.length).toBeGreaterThan(10);
    expect(specs).toContain(DEMO_SPEC);
  });

  it.each(specs)('%s', (name) => {
    const source = fs.readFileSync(path.join(E2E_DIR, name), 'utf8');
    expect(reconcileGuardProblem(name, source)).toBeNull();
  });

  it('the shared realsync setup arms blockRealSync, which stubs every reconcile route', () => {
    const fixtures = fs.readFileSync(path.join(E2E_DIR, 'realsync-fixtures.ts'), 'utf8');
    expect(fixtures).toMatch(/seedRealSyncAccounts[\s\S]*?await blockRealSync\(page\)/);
    const block = fs.readFileSync(path.join(E2E_DIR, 'block-real-sync.ts'), 'utf8');
    expect(block).toContain('/\\/api\\/reconcile\\/check(\\?|$)/');
    expect(block).toContain('/\\/api\\/reconcile(\\?|$)/');
  });

  it('stubs every POST under /api/reconcile/ with a 503, registered before the check stub', () => {
    const block = fs.readFileSync(path.join(E2E_DIR, 'block-real-sync.ts'), 'utf8');
    const writes = block.indexOf("'**/api/reconcile/**'");
    const check = block.indexOf('/\\/api\\/reconcile\\/check(\\?|$)/');
    expect(writes).toBeGreaterThan(-1);
    // Playwright runs the route registered last first: the check stub must come after.
    expect(check).toBeGreaterThan(writes);
    const stub = block.slice(writes, check);
    expect(stub).toContain("method() !== 'POST'");
    expect(stub).toContain('route.fallback()');
    expect(stub).toContain('status: 503');
  });
});
