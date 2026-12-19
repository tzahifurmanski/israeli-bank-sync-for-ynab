import { test, expect } from '@playwright/test';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { SESSIONS_DIR, sessionFile } from './e2e-root';
import { blockRealSync } from './block-real-sync';

test.beforeEach(async ({ page }) => blockRealSync(page));

/**
 * Feature e2e: mark a review row as an inter-account TRANSFER via the grouped payee
 * picker, then import. The YNAB write is stubbed at /api/sessions/:id/import (project
 * rule — a local `npx playwright test` must never call op/YNAB). The transfer-target
 * accounts come from a stubbed /api/ynab/accounts. The import route's transfer split is
 * unit-tested separately (import/route.test.ts); this proves the real-browser flow.
 */

const FIXTURE_ID = 'e2e-transfer-review';
const FIXTURE_PATH = sessionFile(FIXTURE_ID);

const SELF = '00000000-0000-0000-0000-0000000000aa';
const OZ = '00000000-0000-0000-0000-0000000000bb';
const VISA = '00000000-0000-0000-0000-0000000000cc';

const cat = (id: string, name: string) => ({ id, name, fullName: `Everyday: ${name}` });

const fixtureSession = {
  id: FIXTURE_ID,
  createdAt: '2026-05-30T10:00:00.000Z',
  provider: 'hapoalim',
  ynabAccountId: SELF,
  ynabAccountName: 'Checking - Poalim',
  fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
  stats: { totalFetched: 1, matched: 0, pendingMatches: 0, new: 1, skipped: 0 },
  newTransactions: [
    {
      rowId: 'n1', // a generic bank transfer that's really a move to One Zero
      provider: {
        date: '2026-05-20',
        amount: -10000,
        description: 'העברה מהבנק',
        type: 'normal',
        identifier: 'h-n1',
      },
      payeeName: 'העברה מהבנק',
      payeeAutoResolved: false,
      categorySuggestion: null,
      categoryId: 'c1',
      categoryName: 'Misc',
      memo: null,
      reviewStatus: 'pending',
    },
  ],
  pendingUpdates: [],
  skippedTransactions: [],
  categories: [{ groupName: 'Everyday', groupId: 'g1', categories: [cat('c1', 'Misc')] }],
  payeeCategoryMap: [],
  existingPayees: ['פוקס'],
  status: 'pending_review',
};

const accounts = [
  { id: SELF, name: 'Checking - Poalim', transferPayeeId: 'tp-self' },
  { id: OZ, name: 'Checking - One Zero', transferPayeeId: 'tp-oz' },
  { id: VISA, name: 'VISA - 7103', transferPayeeId: 'tp-visa' },
];

test.beforeEach(async () => {
  await mkdir(SESSIONS_DIR, { recursive: true });
  await writeFile(FIXTURE_PATH, JSON.stringify(fixtureSession, null, 2), 'utf8');
});

test.afterEach(async () => {
  await rm(FIXTURE_PATH, { force: true });
});

test('mark a review row as a transfer via the picker, then import (stubbed)', async ({ page }) => {
  // Feed the transfer picker.
  await page.route('**/api/ynab/accounts', (route) => route.fulfill({ json: accounts }));

  // Capture the PATCH that persists the transfer choice, then let it write to disk.
  const patches: Array<Record<string, unknown>> = [];
  await page.route(/\/api\/sessions\/[^/]+\/transaction\/[^/]+$/, async (route) => {
    if (route.request().method() === 'PATCH') patches.push(route.request().postDataJSON());
    await route.continue();
  });

  // Stub the YNAB write (never hit real YNAB from a local e2e).
  let importHit = false;
  await page.route(/\/api\/sessions\/[^/]+\/import$/, async (route) => {
    importHit = true;
    await route.fulfill({ json: { created: 1, updated: 0, errors: [], duplicateImportIds: [] } });
  });

  await page.goto(`/session/${FIXTURE_ID}`);
  const row = page.locator('tr[data-row-id="n1"]');
  await expect(row).toBeVisible({ timeout: 30_000 });

  // Open the payee picker → the grouped "Transfer to/from account" section.
  await row.getByText('העברה מהבנק').first().click();
  const list = page.locator('[data-slot="command-list"]');
  await expect(list.getByText('Transfer to/from account')).toBeVisible();
  await expect(list.getByText('Checking - One Zero')).toBeVisible();
  // No transfer-to-self: the row's own account is excluded from the list.
  await expect(list.getByText('Checking - Poalim')).toHaveCount(0);

  await list.getByText('Checking - One Zero').click();

  // The row is now a transfer: payee shows "Transfer : …", category is the locked pill.
  await expect(row.getByText('Transfer : Checking - One Zero')).toBeVisible();
  await expect(row.getByText('Transfer · N/A')).toBeVisible();

  // The persisted PATCH carried the transfer target and cleared the category.
  await expect.poll(() => patches.find((p) => p.transferPayeeId === 'tp-oz')).toBeTruthy();
  expect(patches.find((p) => p.transferPayeeId === 'tp-oz')?.categoryId).toBeNull();

  // A transfer needs no category → Approve is enabled; approve and import.
  const approve = row.getByRole('button', { name: 'Approve' });
  await expect(approve).toBeEnabled();
  await approve.click();

  await page.getByRole('button', { name: /Import All Approved \(1\)/ }).click();
  await page.getByRole('button', { name: /Import 1 Transaction/ }).click();
  await expect(page.getByText('Import Complete')).toBeVisible({ timeout: 15_000 });
  expect(importHit).toBe(true);
});
