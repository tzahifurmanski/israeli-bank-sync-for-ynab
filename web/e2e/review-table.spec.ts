import { test, expect } from '@playwright/test';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { SESSIONS_DIR, sessionFile } from './e2e-root';
import { blockRealSync } from './block-real-sync';

test.beforeEach(async ({ page }) => blockRealSync(page));

// The dev server (cwd = web/) reads sessions from <projectRoot>/data/sessions.
const FIXTURE_ID = 'e2e-fixture-review-table';
const FIXTURE_PATH = sessionFile(FIXTURE_ID);
const SHOTS = path.resolve(__dirname, '..', 'test-results');

// A session crafted to exercise every restyle branch: Hebrew RTL + Latin
// payees, inflow/outflow, all confidence levels, AI/History/none sources,
// approved/skipped, and a pending update.
const cat = (id: string, name: string) => ({ id, name, fullName: `Everyday: ${name}` });
const fixtureSession = {
  id: FIXTURE_ID,
  createdAt: '2026-05-30T10:00:00.000Z',
  provider: 'oneZero',
  ynabAccountId: '00000000-0000-0000-0000-000000000000',
  ynabAccountName: 'חשבון עו"ש',
  fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
  stats: { totalFetched: 7, matched: 1, pendingMatches: 1, new: 6, skipped: 0 },
  newTransactions: [
    {
      rowId: 'n1', // Hebrew · outflow · high · AI · description differs
      provider: {
        date: '2026-05-31',
        amount: -42.5,
        description: 'SUPER-PHARM TLV',
        type: 'normal',
      },
      payeeName: 'סופרפארם',
      payeeAutoResolved: true,
      categorySuggestion: {
        categoryId: 'c1',
        categoryName: 'Groceries',
        source: 'business_name',
        confidence: 'high',
        reason: 'Matched business name',
      },
      categoryId: 'c1',
      categoryName: 'Groceries',
      memo: null,
      reviewStatus: 'pending',
    },
    {
      rowId: 'n2', // Latin · inflow · medium · History
      provider: { date: '2026-05-28', amount: 120, description: 'Refund Co', type: 'normal' },
      payeeName: 'Refund Co',
      payeeAutoResolved: true,
      categorySuggestion: {
        categoryId: 'c2',
        categoryName: 'Income',
        source: 'payee_history',
        confidence: 'medium',
        reason: 'Seen 4 times before',
      },
      categoryId: 'c2',
      categoryName: 'Income',
      memo: null,
      reviewStatus: 'pending',
    },
    {
      rowId: 'n3', // Hebrew · outflow · low · fuzzy AI
      provider: { date: '2026-05-25', amount: -15.9, description: 'רמי לוי', type: 'normal' },
      payeeName: 'רמי לוי',
      payeeAutoResolved: false,
      categorySuggestion: {
        categoryId: 'c1',
        categoryName: 'Groceries',
        source: 'fuzzy_match',
        confidence: 'low',
        reason: 'Fuzzy name match',
      },
      categoryId: 'c1',
      categoryName: 'Groceries',
      memo: null,
      reviewStatus: 'pending',
    },
    {
      rowId: 'n4', // no suggestion → Needs category, Approve disabled
      provider: {
        date: '2026-05-22',
        amount: -300,
        description: 'UNKNOWN MERCHANT',
        type: 'normal',
      },
      payeeName: 'UNKNOWN MERCHANT',
      payeeAutoResolved: false,
      categorySuggestion: null,
      categoryId: null,
      categoryName: null,
      memo: null,
      reviewStatus: 'pending',
    },
    {
      rowId: 'n5', // approved → green Approve button + edge bar
      provider: { date: '2026-05-20', amount: -55, description: 'ארומה', type: 'normal' },
      payeeName: 'ארומה',
      payeeAutoResolved: true,
      categorySuggestion: {
        categoryId: 'c3',
        categoryName: 'Dining',
        source: 'payee_history',
        confidence: 'high',
        reason: 'Always dining',
      },
      categoryId: 'c3',
      categoryName: 'Dining',
      memo: null,
      reviewStatus: 'approved',
    },
    {
      rowId: 'n6', // skipped → dim + strikethrough
      provider: { date: '2026-05-18', amount: -40, description: 'ONE PLUS FEE', type: 'normal' },
      payeeName: 'ONE PLUS',
      payeeAutoResolved: false,
      categorySuggestion: null,
      categoryId: null,
      categoryName: null,
      memo: null,
      reviewStatus: 'skipped',
    },
  ],
  pendingUpdates: [
    {
      rowId: 'p1',
      provider: { date: '2026-05-15', amount: -88, description: 'פוקס באר שבע', type: 'normal' },
      ynabTransaction: {
        id: 'y1',
        date: '2026-05-14',
        amount: -88000,
        payee_name: 'פוקס',
        memo: null,
        import_id: null,
        cleared: 'uncleared',
      },
      payeeName: 'פוקס',
      categorySuggestion: {
        categoryId: 'c4',
        categoryName: 'Clothing',
        source: 'payee_history',
        confidence: 'high',
        reason: 'Usually clothing',
      },
      categoryId: 'c4',
      categoryName: 'Clothing',
      memo: null,
      reviewStatus: 'pending',
    },
  ],
  skippedTransactions: [],
  categories: [
    {
      groupName: 'Everyday',
      groupId: 'g1',
      categories: [cat('c1', 'Groceries'), cat('c3', 'Dining'), cat('c4', 'Clothing')],
    },
    { groupName: 'Income', groupId: 'g2', categories: [cat('c2', 'Income')] },
  ],
  payeeCategoryMap: [],
  existingPayees: ['סופרפארם', 'Refund Co', 'רמי לוי', 'ארומה', 'פוקס'],
  status: 'pending_review',
};

test.beforeAll(async () => {
  await mkdir(SESSIONS_DIR, { recursive: true });
  await mkdir(SHOTS, { recursive: true });
  await writeFile(FIXTURE_PATH, JSON.stringify(fixtureSession, null, 2), 'utf8');
});

test.afterAll(async () => {
  await rm(FIXTURE_PATH, { force: true });
});

test('restyled review table renders the column system, signed amounts, chips and actions', async ({
  page,
}) => {
  await page.goto(`/session/${FIXTURE_ID}`);

  const table = page.locator('table.conf-edge.table-fixed').first();
  await expect(table).toBeVisible({ timeout: 30_000 });

  // fixed-layout column system: 9 <col> in the colgroup
  await expect(table.locator('colgroup col')).toHaveCount(9);

  // signed amounts: outflow neutral −₪, inflow emerald +₪
  await expect(page.getByText('−₪42.50')).toBeVisible();
  await expect(page.getByText('+₪120.00')).toBeVisible();

  // MM-DD date + provider tile (OZ)
  await expect(page.getByText('05-31')).toBeVisible();
  await expect(page.getByText('OZ').first()).toBeVisible();

  // RTL payee + muted raw-description suffix when it differs
  const payeeBtn = page.locator('tr[data-row-id="n1"] [dir="auto"]').first();
  await expect(payeeBtn).toHaveAttribute('dir', 'auto');
  await expect(page.getByText('SUPER-PHARM TLV')).toBeVisible();

  // source chips inside the category cell
  await expect(page.getByText('AI').first()).toBeVisible();
  await expect(page.getByText('History').first()).toBeVisible();
  await expect(page.getByText('Needs category').first()).toBeVisible();

  // Approve disabled until a category is set (row n4 has none)
  await expect(page.locator('tr[data-row-id="n4"] button[aria-label="Approve"]')).toBeDisabled();
  // Approved row exposes an active "Unapprove" affordance
  await expect(page.locator('tr[data-row-id="n5"] button[aria-label="Unapprove"]')).toBeVisible();

  // the provider tile is labelled with the row's account name (its hover tooltip is covered by
  // the row components' Vitest tests: hovering two tooltips in a row here trips Radix's
  // pointer-in-transit guard, since a Playwright hover is one jump of the mouse)
  await expect(page.locator('tr[data-row-id="n1"] [role="img"]')).toHaveAccessibleName(
    'חשבון עו"ש'
  );

  // source-chip tooltip carries the suggestion reason (the provider tile is a tooltip trigger too,
  // so pick the chip by its label)
  await page
    .locator('tr[data-row-id="n1"] [data-slot="tooltip-trigger"]')
    .filter({ hasText: 'AI' })
    .hover();
  await expect(page.getByText('Matched business name')).toBeVisible();

  // full-table screenshot for visual sign-off
  await table.screenshot({ path: path.join(SHOTS, 'review-table.png') });

  // narrow the viewport → payee truncates, fixed columns hold, no layout break
  await page.setViewportSize({ width: 900, height: 900 });
  await expect(table).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, 'review-table-narrow.png'), fullPage: true });
});
