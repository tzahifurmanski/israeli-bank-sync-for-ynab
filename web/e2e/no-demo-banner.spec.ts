import { test, expect } from '@playwright/test';
import { blockRealSync } from './block-real-sync';

/**
 * The demo banner (DECISIONS #129) is server state, read per request: a normal server never
 * shows it, on any page. Its presence on the demo server is `demo.spec.ts`.
 */

test.beforeEach(async ({ page }) => blockRealSync(page));

for (const path of ['/', '/sessions']) {
  test(`no demo banner on ${path} in a normal run`, async ({ page }) => {
    await page.goto(path);
    await expect(page.locator('body')).toBeVisible();
    await expect(page.getByTestId('demo-banner')).toHaveCount(0);
    await expect(page.getByText('Demo data — nothing here is real')).toHaveCount(0);
  });
}
