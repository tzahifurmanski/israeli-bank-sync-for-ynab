import { test, expect } from '@playwright/test';
import { removeSession, seedSession } from './e2e-root';
import { blockRealSync } from './block-real-sync';

test.beforeEach(async ({ page }) => blockRealSync(page));

const SESSION_ID = 'e2e-review-keyboard';
const ACCT = '00000000-0000-0000-0000-000000000073';

const CATEGORIES = [
  {
    groupId: 'g1',
    groupName: 'Everyday',
    categories: [
      { id: 'c1', name: 'Groceries', fullName: 'Everyday: Groceries' },
      { id: 'c2', name: 'Dining', fullName: 'Everyday: Dining' },
    ],
  },
];

function makeTenRowSession() {
  const newTransactions = Array.from({ length: 10 }, (_, i) => ({
    rowId: `n${i + 1}`,
    provider: {
      // Ascending dates so n1..n10 match the default date-asc table order.
      date: `2026-05-${String(11 + i).padStart(2, '0')}`,
      amount: -(10 + i),
      description: `Merchant ${i + 1}`,
      type: 'normal' as const,
      identifier: `kb-${i + 1}`,
    },
    payeeName: `Merchant ${i + 1}`,
    payeeAutoResolved: false,
    categorySuggestion: null,
    categoryId: null,
    categoryName: null,
    memo: null,
    reviewStatus: 'pending' as const,
  }));

  return {
    id: SESSION_ID,
    createdAt: '2026-05-30T10:00:00.000Z',
    provider: 'oneZero',
    ynabAccountId: ACCT,
    ynabAccountName: 'Checking - 7300',
    fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
    stats: { totalFetched: 10, matched: 0, pendingMatches: 0, new: 10, skipped: 0 },
    newTransactions,
    pendingUpdates: [],
    skippedTransactions: [],
    categories: CATEGORIES,
    payeeCategoryMap: [],
    existingPayees: ['Super-Pharm', 'Corner Bakery'],
    status: 'pending_review' as const,
  };
}

test.afterEach(async () => {
  await removeSession(SESSION_ID);
});

test('categorises and approves ten rows with the keyboard only (AC-1)', async ({ page }) => {
  await seedSession(SESSION_ID, makeTenRowSession());
  await page.goto(`/review?accounts=${ACCT}`);
  await expect(page.getByText('Merchant 1', { exact: true })).toBeVisible();
  await page.locator('body').click({ position: { x: 0, y: 0 } });

  for (let i = 0; i < 10; i++) {
    await page.keyboard.press('j');
    await page.keyboard.press('Enter');
    const search = page.getByPlaceholder('Search categories...');
    await expect(search).toBeFocused();
    await page.keyboard.type('Groceries');
    await page.keyboard.press('Enter');

    // Focus returns to the row so Space approves without a mouse click.
    const row = page.locator(`[data-row-id="${SESSION_ID}::n${i + 1}"]`);
    await expect(row).toBeFocused();
    await page.keyboard.press(' ');
    await expect(row.getByRole('button', { name: 'Unapprove' })).toBeVisible();
  }

  await expect(page.getByRole('button', { name: /Approved\s*10/ })).toBeVisible();
});

test('rowIsReadOnly rows ignore every editing shortcut (AC-2)', async ({ page }) => {
  const base = makeTenRowSession();
  const withReadOnly = {
    ...base,
    status: 'partially_imported' as const,
    stats: { totalFetched: 2, matched: 0, pendingMatches: 0, new: 2, skipped: 0 },
    newTransactions: [
      {
        ...base.newTransactions[0]!,
        rowId: 'ro-1',
        payeeName: 'Imported Merchant',
        categoryId: 'c1',
        categoryName: 'Everyday: Groceries',
        reviewStatus: 'imported' as const,
      },
      {
        ...base.newTransactions[1]!,
        rowId: 'open-2',
        payeeName: 'Open Merchant',
      },
    ],
  };

  await seedSession(SESSION_ID, withReadOnly);
  await page.goto(`/session/${SESSION_ID}`);
  await expect(page.getByText('Imported Merchant', { exact: true })).toBeVisible();
  await page.locator('body').click({ position: { x: 0, y: 0 } });

  // Focus the imported row and press every editing shortcut.
  await page.keyboard.press('j');
  for (const key of ['Enter', 'e', 'm', 't', 's', ' ', 'x']) {
    await page.keyboard.press(key);
  }
  await expect(page.getByPlaceholder('Search categories...')).toHaveCount(0);
  await expect(page.getByPlaceholder('Search payees...')).toHaveCount(0);
  await expect(page.getByPlaceholder('Search accounts...')).toHaveCount(0);
  await expect(page.getByText('Split')).toHaveCount(0);
  await expect(page.locator(`[data-row-id="ro-1"]`)).toContainText('Imported');
});

test('shortcuts list is reachable by keyboard and closes on Esc with focus restored (AC-3)', async ({
  page,
}) => {
  await seedSession(SESSION_ID, makeTenRowSession());
  await page.goto(`/review?accounts=${ACCT}`);
  await expect(page.getByText('Merchant 1', { exact: true })).toBeVisible();
  await page.locator('body').click({ position: { x: 0, y: 0 } });

  // Open from a focused row with `?`, close on Esc, focus returns to the row.
  await page.keyboard.press('j');
  const firstRow = page.locator(`[data-row-id="${SESSION_ID}::n1"]`);
  await expect(firstRow).toBeFocused();

  await page.keyboard.press('?');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Open category picker');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(firstRow).toBeFocused();

  // Toolbar `?` button is also keyboard-reachable and restores focus on Esc.
  const helpBtn = page.getByRole('button', { name: 'Keyboard shortcuts' });
  await helpBtn.focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(helpBtn).toBeFocused();
});
