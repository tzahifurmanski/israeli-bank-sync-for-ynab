import { test, expect } from '@playwright/test';
import { candidateRow } from '../../src/sync/test-support/rows';
import { providerTx } from '../../src/sync/test-support/provider-tx';
import { session } from '../../src/sync/test-support/session';
import { readSession, removeSession, seedSession } from './e2e-root';
import { blockRealSync } from './block-real-sync';

test.beforeEach(async ({ page }) => {
  await blockRealSync(page);
  await page.route('**/api/ynab/accounts', (route) => route.fulfill({ json: [] }));
});

const SESSION_ID = 'e2e-review-keyboard';
const ACCT = '00000000-0000-0000-0000-000000000073';
const REVIEW = `/review?accounts=${ACCT}`;
const groceries = { id: 'c1', name: 'Groceries', fullName: 'Everyday: Groceries' };
const dining = { id: 'c2', name: 'Dining', fullName: 'Everyday: Dining' };

// Ascending dates follow the initial sort. Distinct merchants prevent category propagation.
const rows = Array.from({ length: 10 }, (_, i) => {
  const payeeName = `Merchant ${i + 1}`;
  return candidateRow({
    rowId: `n${i + 1}`,
    payeeName,
    provider: providerTx({
      date: `2026-01-${11 + i}`,
      amount: -(10 + i),
      description: payeeName,
      identifier: `kb-${i + 1}`,
    }),
  });
});

const review = session({
  id: SESSION_ID,
  ynabAccountId: ACCT,
  stats: { totalFetched: 10, matched: 0, pendingMatches: 0, new: 10, skipped: 0 },
  newTransactions: rows,
  categories: [{ groupId: 'g1', groupName: 'Everyday', categories: [groceries, dining] }],
  existingPayees: ['Corner Bakery'],
});

test.afterEach(async () => {
  await removeSession(SESSION_ID);
});

test('categorises and approves ten rows with the keyboard only (AC-1)', async ({ page }) => {
  await seedSession(SESSION_ID, review);
  await page.goto(REVIEW);
  await expect(page.locator('[data-row-id]')).toHaveCount(10);
  const search = page.getByPlaceholder('Search categories...');

  for (const [index, { rowId }] of rows.entries()) {
    const row = page.locator(`[data-row-id="${SESSION_ID}::${rowId}"]`);
    const category = index % 2 === 0 ? dining : groceries;
    const approve = row.getByRole('button', { name: 'Approve', exact: true });
    await page.keyboard.press('j');
    await expect(row).toBeFocused();
    await expect(approve).toBeDisabled();
    await page.keyboard.press('Enter');
    await expect(search).toBeFocused();
    await page.keyboard.type(category.name);
    await expect(search).toHaveValue(category.name);
    await page.keyboard.press('Enter');
    await expect(row).toBeFocused();
    await expect(row.getByRole('button', { name: category.fullName })).toBeVisible();
    await expect(approve).toBeEnabled();

    await page.keyboard.press('Space');
    await expect(row.getByRole('button', { name: 'Unapprove' })).toBeVisible();
    await expect(row).toBeFocused();
  }

  await expect(page.getByRole('button', { name: /^Approved\s*10$/ })).toBeVisible();
  // The UI is optimistic. Confirm that both edits landed on every distinct row.
  await expect
    .poll(() => readSession(SESSION_ID))
    .toMatchObject({
      newTransactions: rows.map(({ rowId }, index) => ({
        rowId,
        categoryId: index % 2 === 0 ? dining.id : groceries.id,
        reviewStatus: 'approved',
      })),
    });
});

for (const { status, reviewStatus, label, path, key } of [
  {
    status: 'partially_imported',
    reviewStatus: 'imported',
    label: 'Imported',
    path: REVIEW,
    key: `${SESSION_ID}::n1`,
  },
  {
    status: 'closed',
    reviewStatus: 'pending',
    label: 'Not triaged',
    path: `/session/${SESSION_ID}`,
    key: 'n1',
  },
] as const) {
  test(`read-only row in a ${status} session ignores every editing shortcut (AC-2)`, async ({
    page,
  }) => {
    const first = candidateRow({
      rowId: 'n1',
      provider: providerTx({ date: '2026-01-11', description: 'Frozen Merchant' }),
      payeeName: 'Frozen Merchant',
      categoryId: groceries.id,
      categoryName: groceries.fullName,
      reviewStatus,
    });
    await seedSession(SESSION_ID, {
      ...review,
      status,
      newTransactions: [first, ...rows.slice(1)],
    });
    const writes: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'PATCH') writes.push(request.url());
    });
    await page.goto(path);
    const row = page.locator(`[data-row-id="${key}"]`);
    await expect(row.getByText(label, { exact: true })).toBeVisible();
    await page.keyboard.press('j');
    await expect(row).toBeFocused();
    for (const shortcut of ['Enter', 'e', 'm', 't', 's', 'Space', 'x']) {
      await page.keyboard.press(shortcut);
      await expect(row).toBeFocused();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page.locator('[data-split-editor-for]')).toHaveCount(0);
      await expect(row.getByText(label, { exact: true })).toBeVisible();
    }
    await page.keyboard.press('j');
    await expect(page.locator('[data-row-id]').nth(1)).toBeFocused();
    expect(writes).toEqual([]);
  });
}

test('shortcuts list opens by keyboard and closes on Esc with focus restored (AC-3)', async ({
  page,
}) => {
  await seedSession(SESSION_ID, review);
  await page.goto(REVIEW);
  const firstRow = page.locator(`[data-row-id="${SESSION_ID}::n1"]`);
  await expect(firstRow).toBeVisible();
  await page.keyboard.press('j');
  await expect(firstRow).toBeFocused();

  await page.keyboard.press('?');
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Open category picker');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(firstRow).toBeFocused();

  // Tab backwards from the first row through any intervening table controls.
  const help = page.getByRole('button', { name: 'Keyboard shortcuts' });
  await expect
    .poll(
      async () => {
        await page.keyboard.press('Shift+Tab');
        return help.evaluate((button) => button === document.activeElement);
      },
      { intervals: [0] }
    )
    .toBe(true);
  await expect(help).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(help).toBeFocused();
});
