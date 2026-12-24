import { test, expect, type Page } from '@playwright/test';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { SESSIONS_DIR, sessionFile } from './e2e-root';
import { blockRealSync } from './block-real-sync';

test.beforeEach(async ({ page }) => blockRealSync(page));

// The dev server (cwd = web/) reads sessions from <projectRoot>/data/sessions.
const ID_A = 'e2e-merge-a';
const ID_B = 'e2e-merge-b';
const ACCT_A = 'aaaaaaaa-0000-0000-0000-000000000000';
const ACCT_B = 'bbbbbbbb-0000-0000-0000-000000000000';
const SHOTS = path.resolve(__dirname, '..', 'test-results');

const cat = (id: string, name: string) => ({ id, name, fullName: `Everyday: ${name}` });

// Two accounts, DIFFERENT providers, and DELIBERATELY-COLLIDING rowIds ("n1" in
// both) to exercise the gid namespacing that is the multi-account review's central hazard.
const sessionA = {
  id: ID_A,
  createdAt: '2026-05-30T10:00:00.000Z',
  provider: 'oneZero',
  ynabAccountId: ACCT_A,
  ynabAccountName: 'חשבון עו"ש', // Hebrew (RTL chip)
  fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
  stats: { totalFetched: 2, matched: 0, pendingMatches: 0, new: 2, skipped: 0 },
  newTransactions: [
    {
      rowId: 'n1', // high · payee_history → eligible for "Approve high-confidence"
      provider: {
        date: '2026-05-31',
        amount: -42.5,
        description: 'SUPER-PHARM TLV',
        type: 'normal',
      },
      payeeName: 'סופרפארם',
      payeeAutoResolved: true,
      categorySuggestion: {
        categoryId: 'ca1',
        categoryName: 'Groceries',
        source: 'payee_history',
        confidence: 'high',
        reason: 'Seen before',
      },
      categoryId: 'ca1',
      categoryName: 'Groceries',
      memo: null,
      reviewStatus: 'pending',
    },
    {
      rowId: 'n2', // already approved → footer "to create"
      provider: { date: '2026-05-28', amount: -10, description: 'AROMA', type: 'normal' },
      payeeName: 'ארומה',
      payeeAutoResolved: true,
      categorySuggestion: {
        categoryId: 'ca1',
        categoryName: 'Groceries',
        source: 'payee_history',
        confidence: 'high',
        reason: 'Always',
      },
      categoryId: 'ca1',
      categoryName: 'Groceries',
      memo: null,
      reviewStatus: 'approved',
    },
  ],
  pendingUpdates: [],
  skippedTransactions: [],
  categories: [{ groupName: 'Everyday', groupId: 'gA', categories: [cat('ca1', 'Groceries')] }],
  payeeCategoryMap: [],
  existingPayees: ['סופרפארם', 'ארומה'],
  status: 'pending_review',
};

const sessionB = {
  id: ID_B,
  createdAt: '2026-05-30T11:00:00.000Z',
  provider: 'visaCal',
  ynabAccountId: ACCT_B,
  ynabAccountName: 'Visa - 7103',
  fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
  stats: { totalFetched: 2, matched: 1, pendingMatches: 1, new: 1, skipped: 0 },
  newTransactions: [
    {
      rowId: 'n1', // COLLIDES with sessionA's n1
      provider: { date: '2026-05-30', amount: -75, description: 'SHELL', type: 'normal' },
      payeeName: 'Shell',
      payeeAutoResolved: true,
      categorySuggestion: {
        categoryId: 'cb1',
        categoryName: 'Fuel',
        source: 'payee_history',
        confidence: 'high',
        reason: 'Seen before',
      },
      categoryId: 'cb1',
      categoryName: 'Fuel',
      memo: null,
      reviewStatus: 'pending',
    },
  ],
  pendingUpdates: [
    {
      rowId: 'p1', // already approved → footer "to update"
      provider: { date: '2026-05-15', amount: -88, description: 'FOX', type: 'normal' },
      ynabTransaction: {
        id: 'y1',
        date: '2026-05-14',
        amount: -88000,
        payee_name: 'Fox',
        memo: null,
        import_id: null,
        cleared: 'uncleared',
      },
      payeeName: 'Fox',
      categorySuggestion: {
        categoryId: 'cb2',
        categoryName: 'Clothing',
        source: 'payee_history',
        confidence: 'high',
        reason: 'Usually',
      },
      categoryId: 'cb2',
      categoryName: 'Clothing',
      memo: null,
      reviewStatus: 'approved',
    },
  ],
  skippedTransactions: [],
  categories: [
    {
      groupName: 'Everyday',
      groupId: 'gB',
      categories: [cat('cb1', 'Fuel'), cat('cb2', 'Clothing')],
    },
  ],
  payeeCategoryMap: [],
  existingPayees: ['Shell', 'Fox'],
  status: 'pending_review',
};

const REVIEW_URL = `/review?accounts=${ACCT_A},${ACCT_B}`;

test.beforeAll(async () => {
  await mkdir(SESSIONS_DIR, { recursive: true });
  await mkdir(SHOTS, { recursive: true });
  await writeFile(sessionFile(ID_A), JSON.stringify(sessionA, null, 2), 'utf8');
  await writeFile(sessionFile(ID_B), JSON.stringify(sessionB, null, 2), 'utf8');
});

test.afterAll(async () => {
  await rm(sessionFile(ID_A), { force: true });
  await rm(sessionFile(ID_B), { force: true });
});

/**
 * Intercept the MUTATING endpoints so the test never writes the seeded fixtures
 * and never calls YNAB — and so we can assert the per-session fan-out. GETs
 * (`/api/sessions`, `/api/sessions/:id`) hit the real dev server.
 */
async function stubMutations(page: Page) {
  const calls = {
    bulk: [] as string[],
    imports: [] as string[],
  };

  await page.route(/\/api\/sessions\/[^/]+\/transaction\//, async (route) => {
    const url = route.request().url();
    if (url.endsWith('/bulk')) {
      calls.bulk.push(url);
      await route.fulfill({ json: { updated: 1 } });
    } else {
      await route.fulfill({ json: {} }); // single PATCH — don't mutate the fixture
    }
  });

  await page.route(/\/api\/sessions\/[^/]+\/import$/, async (route) => {
    calls.imports.push(route.request().url());
    await route.fulfill({ json: { created: 1, updated: 0, errors: [], duplicateImportIds: [] } });
  });

  return calls;
}

test('review filters and amount search survive reload', async ({ page }) => {
  await page.goto(REVIEW_URL);
  const search = page.getByPlaceholder('Search...');
  await search.fill('42.50');
  await page.getByLabel('From date').fill('2026-05-31');
  await page.getByLabel('To date').fill('2026-05-31');
  await page.getByLabel('Filter by category').selectOption('ca1');
  await page.getByLabel('Group by payee').check();
  await page.reload();
  await expect(search).toHaveValue('42.50');
  await expect(page.getByLabel('From date')).toHaveValue('2026-05-31');
  await expect(page.getByLabel('To date')).toHaveValue('2026-05-31');
  await expect(page.getByLabel('Filter by category')).toHaveValue('ca1');
  await expect(page.getByLabel('Group by payee')).toBeChecked();
  await expect(page.locator('tbody tr')).toHaveCount(1);
});

test('bulk approval sends only checked rows still visible after amount search', async ({
  page,
}) => {
  const calls = await stubMutations(page);
  await page.goto(REVIEW_URL);
  await page.getByRole('checkbox', { name: 'Select all visible transactions' }).click();
  await expect(page.getByText('4 selected')).toBeVisible();
  await page.getByPlaceholder('Search...').fill('42.50');
  await expect(page.getByText('1 selected')).toBeVisible();

  const request = page.waitForRequest((req) => req.url().endsWith('/transaction/bulk'));
  await page.getByRole('button', { name: 'Approve Selected' }).click();
  expect((await request).postDataJSON()).toEqual({ action: 'approve-selected', rowIds: ['n1'] });
  await expect(page.getByText('1 selected')).toHaveCount(0);
  expect(calls.bulk).toEqual([expect.stringContaining(`/sessions/${ID_A}/transaction/bulk`)]);
});

test('merges two accounts with colliding rowIds into one namespaced, filterable table', async ({
  page,
}) => {
  await stubMutations(page);
  await page.goto(REVIEW_URL);

  // Context header: 4 rows across 2 accounts.
  const h1 = page.getByRole('heading', { level: 1 });
  await expect(h1).toBeVisible({ timeout: 30_000 });
  await expect(h1).toContainText('4 transactions');
  await expect(h1).toContainText('2 accounts');

  // THE namespacing proof: both colliding rowIds exist as DISTINCT gid rows.
  await expect(page.locator(`tr[data-row-id="${ID_A}::n1"]`)).toHaveCount(1);
  await expect(page.locator(`tr[data-row-id="${ID_B}::n1"]`)).toHaveCount(1);

  // Both providers render (OZ row tile for A; CAL chip for B).
  await expect(page.getByText('OZ').first()).toBeVisible();

  // Account filter chips: All + 2 accounts, with per-account counts.
  await expect(page.getByRole('button', { name: /All accounts/ })).toBeVisible();
  const chipB = page.getByRole('button', { name: /Visa - 7103/ });
  await expect(chipB).toBeVisible();
  await expect(page.getByText('CAL').first()).toBeVisible();

  // Filter to account B → account A's rows disappear, B's remain.
  await chipB.click();
  await expect(page.locator(`tr[data-row-id="${ID_A}::n1"]`)).toHaveCount(0);
  await expect(page.locator(`tr[data-row-id="${ID_B}::n1"]`)).toHaveCount(1);

  // Back to all → both present again.
  await page.getByRole('button', { name: /All accounts/ }).click();
  await expect(page.locator(`tr[data-row-id="${ID_A}::n1"]`)).toHaveCount(1);

  // Select-all spans both accounts (4 visible rows).
  await page.locator('thead [role="checkbox"]').first().click();
  await expect(page.getByText('4 selected')).toBeVisible();

  await page.screenshot({ path: path.join(SHOTS, 'review-merge.png'), fullPage: true });
});

test('a single-account review names that account in the header', async ({ page }) => {
  await stubMutations(page);
  await page.goto(`/review?accounts=${ACCT_A}`);

  // No filter chips for one account, so the title itself says which account this is.
  const h1 = page.getByRole('heading', { level: 1 });
  await expect(h1).toBeVisible({ timeout: 30_000 });
  await expect(h1).toContainText('חשבון עו"ש');
  await expect(h1).toContainText('2 transactions');
  await expect(h1).not.toContainText('account');
  await expect(page.getByRole('button', { name: /All accounts/ })).toHaveCount(0);
});

test('"Approve high-confidence" fans out ONE bulk call per session', async ({ page }) => {
  const calls = await stubMutations(page);
  await page.goto(REVIEW_URL);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 });

  // Approve high-confidence → one bulk PATCH per session.
  await page.getByRole('button', { name: /Approve high-confidence/ }).click();
  await expect.poll(() => calls.bulk.length).toBe(2);
  expect(calls.bulk.some((u) => u.includes(`/${ID_A}/`))).toBe(true);
  expect(calls.bulk.some((u) => u.includes(`/${ID_B}/`))).toBe(true);
});

test('cross-account import aggregates the footer + dialog and loops the per-session endpoint', async ({
  page,
}) => {
  const calls = await stubMutations(page);
  await page.goto(REVIEW_URL);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 });

  // Footer reflects the two pre-approved rows (n2 to create, p1 to update).
  const importBtn = page.getByRole('button', { name: /Import 2 to YNAB/ });
  await expect(importBtn).toBeVisible();
  await importBtn.click();

  // Set-mode confirm aggregates across accounts (scope to the dialog — the
  // header also says "2 accounts").
  const dialog = page.getByRole('alertdialog');
  await expect(dialog.getByText('Import to YNAB')).toBeVisible();
  await expect(dialog.getByText('2 accounts', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: /Import 2 Transactions/ }).click();

  // One import POST per session, then the "All set!" success.
  await expect(page.getByText('All set!')).toBeVisible({ timeout: 15_000 });
  expect(calls.imports.length).toBe(2);
  expect(calls.imports.some((u) => u.includes(`/${ID_A}/`))).toBe(true);
  expect(calls.imports.some((u) => u.includes(`/${ID_B}/`))).toBe(true);

  // Close the loop: back to the dashboard.
  await page.getByRole('button', { name: /Back to dashboard/ }).click();
  await expect(page).toHaveURL(/\/$|\/\?/);
});
