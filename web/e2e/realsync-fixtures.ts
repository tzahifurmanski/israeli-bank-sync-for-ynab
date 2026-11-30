import { test, expect, type Page } from '@playwright/test';
import { blockRealSync } from './block-real-sync';
import { clearAccounts, seedAccounts } from './e2e-root';

/**
 * Shared scaffold for realsync specs (web/e2e/*.realsync.spec.ts). Extracted
 * once the accounts-config backup/seed/restore dance and the OneZero hard
 * safety net hit three independent copies (token-refresh, hapoalim-banner,
 * sync-cancel).
 *
 * Deliberately NOT generic beyond this: the `POST /api/sync` / `GET
 * /api/sync/status` stub bodies differ per scenario and stay inline in each
 * spec, and there is no typed builder for the `JobState` literals — no e2e
 * spec in this suite uses `import type` for its stub payloads, and a
 * suite-wide convention change is a separate follow-up, not this module's job.
 */

/**
 * Registers the `beforeEach`/`afterEach` pair every realsync spec needs: arm
 * `blockRealSync`, write `accountsConfig` as the e2e project root's
 * `config/accounts.json` (web/e2e/e2e-root.ts — never the checkout's own), and
 * remove it after each test. Call this at MODULE SCOPE, the same calling
 * convention as `test.beforeEach` itself — it registers hooks, it does not run
 * them.
 */
export function seedRealSyncAccounts(accountsConfig: unknown): void {
  test.beforeEach(async ({ page }) => {
    await blockRealSync(page);
    await seedAccounts(accountsConfig);
  });

  test.afterEach(async () => {
    await clearAccounts();
  });
}

/**
 * The hard OneZero safety net every realsync spec touching `/sync` arms
 * FIRST, before its own explicit stubs: aborts every `/api/onezero/**` call
 * and counts the hits. A real request route here would place a REAL phone
 * call, so it must never fire once a spec's explicit stubs are in place —
 * callers assert `counts.safetyNet === 0` at the end.
 */
export async function installOneZeroSafetyNet(
  page: Page,
  counts: { safetyNet: number }
): Promise<void> {
  await page.route('**/api/onezero/**', (route) => {
    counts.safetyNet++;
    return route.abort();
  });
}

/**
 * Dashboard → "Sync all accounts" → `/sync` — byte-identical across every
 * realsync spec that launches the whole plan (as opposed to one account via
 * the per-row "Sync this account" button, which stays inline per spec).
 */
export async function launchSyncAll(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByRole('button', { name: /Sync all accounts/ }).click();
  await expect(page).toHaveURL(/\/sync$/);
}
