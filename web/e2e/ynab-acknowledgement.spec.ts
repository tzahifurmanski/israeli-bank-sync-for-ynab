import { test, expect } from '@playwright/test';
import { blockRealSync } from './block-real-sync';
import { clearYnabAcknowledgement, ynabAcknowledgementExists } from './e2e-root';
import { acknowledgeYnabNotice } from './ynab-acknowledgement';

/**
 * YNAB's third-party notice (DECISIONS #158): until the person acknowledges it, every page shows
 * it instead of the app, and the server refuses what would reach YNAB. `globalSetup`
 * acknowledges it for the rest of the suite; this spec takes that back, and puts it back after.
 */

test.beforeEach(async ({ page }) => {
  await blockRealSync(page);
  await clearYnabAcknowledgement();
});

test.afterEach(async ({ baseURL }) => {
  if (baseURL === undefined) throw new Error('no baseURL');
  await acknowledgeYnabNotice(baseURL);
});

test('the notice blocks the app until "I understand", once', async ({ page }) => {
  await page.goto('/');

  const gate = page.getByTestId('ynab-acknowledgement-gate');
  await expect(gate).toBeVisible();
  await expect(gate).toContainText('Such OAuth Apps are not officially supported by YNAB');
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);

  // The server holds the rule on its own: a balance check is refused, no job starts.
  const refused = await page.request.post('/api/reconcile/check', {
    data: { accountIds: ['e2ed0000-0000-4000-8000-000000000000'] },
  });
  expect(refused.status()).toBe(428);

  await page.getByRole('button', { name: 'I understand' }).click();

  await expect(gate).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  expect(await ynabAcknowledgementExists()).toBe(true);

  // Once: a fresh load goes straight to the app.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(gate).toHaveCount(0);
});
