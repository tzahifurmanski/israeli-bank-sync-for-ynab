import { test, expect } from '@playwright/test';
import { seedRealSyncAccounts, installOneZeroSafetyNet } from './realsync-fixtures';

/**
 * Per-account sync carrying the selected months lookback. The simulated
 * runner (:3141 — the rest of dashboard.spec.ts, `chromium` project) never
 * calls `POST /api/sync` at all — only the real runner does — so this needs
 * the real-sync-flavored server (:3142).
 *
 * Review-batch note: this test originally lived in `dashboard.spec.ts`,
 * reaching across servers via an absolute `page.goto('http://localhost:3142/')`
 * while staying nominally in the `chromium` project. That worked (both
 * webServers boot unconditionally regardless of project), but
 * `--project=chromium-realsync` silently excluded it and the file's own
 * project label (`chromium`) was dishonest about which server the test
 * actually drove — moved here so the filename/project match the server for
 * real, same as every other `*.realsync.spec.ts` file.
 */

const ID = {
  solo: 'e2ed0002-aaaa-aaaa-aaaa-aaaaaaaaaaa1',
};

const accountsConfig = {
  budgetName: 'E2E Dashboard Months Budget',
  mappings: [
    {
      ynabAccountId: ID.solo,
      ynabAccountName: 'Poalim - Solo',
      provider: 'hapoalim',
      owner: 'Shared',
      kind: 'bank',
    },
  ],
};

seedRealSyncAccounts(accountsConfig);

test('per-account sync carries the selected months lookback and only that one account', async ({
  page,
}) => {
  const counts = { safetyNet: 0 };
  await installOneZeroSafetyNet(page, counts);

  const posted: Array<{ accountIds?: string[]; months?: number }> = [];

  await page.route('**/api/sync', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    posted.push(route.request().postDataJSON() as { accountIds?: string[]; months?: number });
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ jobId: 'e2e-dashm-job' }),
    });
  });
  await page.route('**/api/sync/status**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        jobId: 'e2e-dashm-job',
        status: 'done',
        accounts: [
          {
            accountId: ID.solo,
            name: 'Poalim - Solo',
            provider: 'hapoalim',
            phase: 'done',
            fetched: 0,
            matched: 0,
            neu: 0,
            pending: 0,
          },
        ],
      }),
    })
  );

  await page.goto('/');
  const months = page.getByRole('combobox', { name: 'Months to sync' });
  await months.click();
  await page.getByRole('option', { name: '3 months' }).click();
  await expect(months).toHaveText('3 months');

  // Only one account is seeded, so its "Sync this account" button is unique.
  await page.getByRole('button', { name: 'Sync this account' }).click();
  await expect(page).toHaveURL(/\/sync$/);

  await expect.poll(() => posted.length).toBe(1);
  expect(posted[0]?.months).toBe(3);
  expect(posted[0]?.accountIds).toEqual([ID.solo]);

  expect(counts.safetyNet).toBe(0);
});
