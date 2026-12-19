import { test, expect } from '@playwright/test';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { SESSIONS_DIR, sessionFile } from './e2e-root';
import { blockRealSync } from './block-real-sync';

test.beforeEach(async ({ page }) => blockRealSync(page));

/**
 * Feature e2e: a pending row whose EXISTING YNAB transaction is already a split is
 * read-only for categorization — no `CategoryPicker` on the row at all, which is the actual
 * fix for the bug where YNAB's non-assignable "Split" pseudo-category got learned from history
 * and silently clobbered onto new rows (see `isLockedSplit` / `CategoryCell`'s
 * `existingSplitLines` branch in the source). The bank-fetched amount (₪187.36) deliberately
 * differs from the existing YNAB split's own total (₪191.33, i.e. a phone bill whose total
 * moved since the split was created) — the amount-mismatch banner explains this rather than
 * offering to "fix" it, because YNAB ignores amount edits on an existing split (measured, not
 * guessed — see `PENDING_SPLIT_CONVERSION_SUPPORTED`'s probe doc in src/sync/splits.ts).
 *
 * The YNAB write is stubbed at `/api/sessions/:id/import` (the `transfer-review.spec.ts`
 * pattern) so a LOCAL `npx playwright test` never calls op/YNAB. `/api/ynab/accounts` is
 * stubbed too per the project's blanket e2e safety rule.
 */

const FIXTURE_ID = 'e2e-split-existing';
const FIXTURE_PATH = sessionFile(FIXTURE_ID);

const cat = (id: string, name: string) => ({ id, name, fullName: `Everyday: ${name}` });

const fixtureSession = {
  id: FIXTURE_ID,
  createdAt: '2026-07-20T10:00:00.000Z',
  provider: 'visaCal',
  ynabAccountId: '00000000-0000-0000-0000-0000000000ee',
  ynabAccountName: 'VISA - 7103',
  fetchDateRange: { start: '2026-07-01', end: '2026-07-31' },
  stats: { totalFetched: 1, matched: 0, pendingMatches: 1, new: 0, skipped: 0 },
  newTransactions: [],
  pendingUpdates: [
    {
      rowId: 'p1',
      provider: {
        date: '2026-07-10',
        amount: -187.36,
        description: 'פרטנר תקשורת',
        type: 'normal',
      },
      ynabTransaction: {
        id: 'y1',
        date: '2026-07-09',
        amount: -191330,
        payee_name: 'פרטנר',
        memo: null,
        import_id: null,
        cleared: 'uncleared',
        category_id: 'aa000005-0000-4000-8000-000000000005',
        category_name: 'Split',
        subtransactions: [
          {
            id: 'sub-1',
            amount: -88430,
            category_id: 'c-net',
            category_name: '📡 Internet',
            memo: null,
            payee_name: null,
            transfer_account_id: null,
          },
          {
            id: 'sub-2',
            amount: -73000,
            category_id: 'c-shared',
            category_name: 'Monthly - Bought for someone else',
            memo: 'אינטרנט קו נוסף',
            payee_name: null,
            transfer_account_id: null,
          },
          {
            id: 'sub-3',
            amount: -29900,
            category_id: 'c-mobile',
            category_name: '📱 Communications',
            memo: 'סלולר אלכס',
            payee_name: null,
            transfer_account_id: null,
          },
        ],
      },
      payeeName: 'פרטנר',
      categorySuggestion: null,
      categoryId: null,
      categoryName: null,
      memo: null,
      reviewStatus: 'pending',
      categoryLocked: true,
    },
  ],
  skippedTransactions: [],
  categories: [{ groupName: 'Everyday', groupId: 'g1', categories: [cat('c-net', '📡 Internet')] }],
  payeeCategoryMap: [],
  existingPayees: ['פרטנר'],
  status: 'pending_review',
};

test.beforeEach(async () => {
  await mkdir(SESSIONS_DIR, { recursive: true });
  await writeFile(FIXTURE_PATH, JSON.stringify(fixtureSession, null, 2), 'utf8');
});

test.afterEach(async () => {
  await rm(FIXTURE_PATH, { force: true });
});

test('an existing YNAB split is read-only and its amount mismatch is explained', async ({
  page,
}) => {
  await page.route('**/api/ynab/accounts', (route) => route.fulfill({ json: [] }));

  let importHit = false;
  await page.route(/\/api\/sessions\/[^/]+\/import$/, async (route) => {
    importHit = true;
    await route.fulfill({ json: { created: 0, updated: 1, errors: [], duplicateImportIds: [] } });
  });

  await page.goto(`/session/${FIXTURE_ID}`);
  const row = page.locator('tr[data-row-id="p1"]');
  await expect(row).toBeVisible({ timeout: 30_000 });

  // 1) A locked "Split · 3 lines" pill — NOT a picker. Clicking it opens no category search
  // because there is no CategoryPicker on this row at all (the fix for the clobbering bug).
  const pill = row.getByText('🔒 Split · 3 lines');
  await expect(pill).toBeVisible();
  await expect(pill).toHaveAttribute('aria-disabled', 'true');
  await expect(row.getByText('Select category...')).toHaveCount(0);
  await pill.click();
  await expect(page.locator('[data-slot="command-list"]')).toHaveCount(0);

  // 2) Expanding the row's detail lists all three sub-lines with their categories/memos and
  // signed amounts, plus a Total of −₪191.33.
  const detailToggle = row.getByRole('button', { name: /update/ });
  await detailToggle.click();
  const detailRow = page.locator('tr', { hasText: 'Updating existing:' });
  await expect(detailRow).toBeVisible();
  await expect(detailRow.getByText('📡 Internet')).toBeVisible();
  await expect(detailRow.getByText('−₪88.43')).toBeVisible();
  await expect(detailRow.getByText('Monthly - Bought for someone else')).toBeVisible();
  await expect(detailRow.getByText('אינטרנט קו נוסף')).toBeVisible();
  await expect(detailRow.getByText('−₪73.00')).toBeVisible();
  await expect(detailRow.getByText('📱 Communications')).toBeVisible();
  await expect(detailRow.getByText('סלולר אלכס')).toBeVisible();
  await expect(detailRow.getByText('−₪29.90')).toBeVisible();
  await expect(detailRow.getByText('Total', { exact: true })).toBeVisible();
  await expect(detailRow.getByText('−₪191.33').first()).toBeVisible();

  // 3) The mismatch banner is present, names both the bank amount (row's own cell) and the
  // existing split's total, and explains that YNAB ignores amount edits on a split — with no
  // "fix amount" control anywhere (there is nothing a click here could actually change).
  await expect(row.getByText('−₪187.36')).toBeVisible();
  const banner = detailRow.getByRole('status');
  await expect(banner).toContainText(
    'YNAB ignores amount changes on split transactions — importing this update changes the payee and memo only.'
  );
  await expect(page.getByRole('button', { name: /fix amount/i })).toHaveCount(0);

  // 4) Payee and memo are still editable — proving only the CATEGORY was locked.
  await row.getByText('פרטנר').first().click();
  const commandList = page.locator('[data-slot="command-list"]');
  await expect(commandList).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(commandList).toHaveCount(0);

  const memoInput = row.locator('textarea[placeholder="Add memo..."]');
  await expect(memoInput).toBeEditable();
  await memoInput.fill('שיחת בירור');
  await expect(memoInput).toHaveValue('שיחת בירור');
  await memoInput.blur();

  const approve = row.getByRole('button', { name: 'Approve' });
  await expect(approve).toBeEnabled();

  // 5) Import (stubbed) succeeds.
  await approve.click();
  await page.getByRole('button', { name: /Import All Approved \(1\)/ }).click();
  await page.getByRole('button', { name: /Import 1 Transaction/ }).click();
  await expect(page.getByText('Import Complete')).toBeVisible({ timeout: 15_000 });
  expect(importHit).toBe(true);

  // 6) Bidi guard: with the Hebrew payee, the row's own amount renders LTR with the minus
  // (U+2212, not a plain hyphen) leading.
  const amountCell = row.locator('td[dir="ltr"]', { hasText: '₪' });
  await expect(amountCell).toHaveAttribute('dir', 'ltr');
  const amountText = (await amountCell.textContent())?.trim() ?? '';
  expect(amountText.startsWith('−')).toBe(true);
});
