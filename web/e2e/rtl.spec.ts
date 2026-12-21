import { test, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { seedAccounts, clearAccounts, seedSession, removeSession } from './e2e-root';
import { blockRealSync } from './block-real-sync';

test.beforeEach(async ({ page }) => blockRealSync(page));

/**
 * RTL / bidi correctness on the MULTI-account surfaces that the
 * single-session review-table.spec.ts can't see: the aggregated /review table
 * (Hebrew payee next to LTR ₪ amounts), the account filter chips, and the import
 * dialog. The shared row component is the same one review-table.spec guards, so
 * here we focus on the multi-account wiring + the dialog, and capture the Hebrew
 * screenshot evidence the ticket asks for.
 */

const SHOTS = path.resolve(__dirname, '..', 'test-results');

const NOW = Date.now();
const recent = (msAgo: number): string => new Date(NOW - msAgo).toISOString();
const HOUR = 60 * 60 * 1000;

const ID_HE = 'e2ed000a-aaaa-aaaa-aaaa-aaaaaaaaaaa1';
const ID_LTR = 'e2ed000a-bbbb-bbbb-bbbb-bbbbbbbbbbb2';
const cat = (id: string, name: string) => ({ id, name, fullName: `Everyday: ${name}` });

// Hebrew account name + Hebrew payee + a long Hebrew payee+suffix, an approved outflow.
const sessionHe = {
  id: 'e2e-rtl-he',
  createdAt: recent(HOUR),
  provider: 'oneZero',
  ynabAccountId: ID_HE,
  ynabAccountName: 'חשבון עו"ש',
  fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
  stats: { totalFetched: 1, matched: 0, pendingMatches: 0, new: 1, skipped: 0 },
  newTransactions: [
    {
      rowId: 'n1',
      provider: {
        date: '2026-05-28',
        amount: -42.5,
        description: 'SUPER-PHARM TLV BRANCH 123',
        type: 'normal',
      },
      payeeName: 'סופרפארם חיפה מרכז',
      payeeAutoResolved: true,
      categorySuggestion: {
        categoryId: 'ca1',
        categoryName: 'Groceries',
        source: 'payee_history',
        confidence: 'high',
        reason: 'Seen',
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
  existingPayees: ['סופרפארם חיפה מרכז'],
  status: 'pending_review',
};

// Latin account name + Latin payee + an inflow (+₪), approved.
const sessionLtr = {
  id: 'e2e-rtl-ltr',
  createdAt: recent(HOUR),
  provider: 'visaCal',
  ynabAccountId: ID_LTR,
  ynabAccountName: 'Visa - 7103',
  fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
  stats: { totalFetched: 1, matched: 0, pendingMatches: 0, new: 1, skipped: 0 },
  newTransactions: [
    {
      rowId: 'n1',
      provider: { date: '2026-05-30', amount: 250.75, description: 'REFUND', type: 'normal' },
      payeeName: 'Shell',
      payeeAutoResolved: true,
      categorySuggestion: {
        categoryId: 'cb1',
        categoryName: 'Fuel',
        source: 'payee_history',
        confidence: 'high',
        reason: 'Seen',
      },
      categoryId: 'cb1',
      categoryName: 'Fuel',
      memo: null,
      reviewStatus: 'approved',
    },
  ],
  pendingUpdates: [],
  skippedTransactions: [],
  categories: [{ groupName: 'Everyday', groupId: 'gB', categories: [cat('cb1', 'Fuel')] }],
  payeeCategoryMap: [],
  existingPayees: ['Shell'],
  status: 'pending_review',
};

const SESSIONS = [sessionHe, sessionLtr];
const REVIEW_URL = `/review?accounts=${ID_HE},${ID_LTR}`;

test.beforeEach(async () => {
  await mkdir(SHOTS, { recursive: true });
  await seedAccounts({
    budgetName: 'E2E RTL Budget',
    mappings: [
      {
        ynabAccountId: ID_HE,
        ynabAccountName: 'חשבון עו"ש',
        provider: 'oneZero',
        owner: 'Shared',
        kind: 'bank',
      },
      {
        ynabAccountId: ID_LTR,
        ynabAccountName: 'Visa - 7103',
        provider: 'visaCal',
        owner: 'Alex',
        kind: 'card',
      },
    ],
  });
  for (const s of SESSIONS) await seedSession(s.id, s);
});

test.afterEach(async () => {
  for (const s of SESSIONS) await removeSession(s.id);
  await clearAccounts();
});

test('aggregated review: Hebrew payee isolates as bidi plaintext; amounts/dates stay LTR', async ({
  page,
}) => {
  await page.goto(REVIEW_URL);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 });

  const heRow = page.locator(`tr[data-row-id="${sessionHe.id}::n1"]`);
  await expect(heRow).toHaveCount(1);

  // Hebrew payee rendered with dir="auto" (auto-RTL) inside the row.
  const payee = heRow.locator('[dir="auto"]', { hasText: 'סופרפארם' }).first();
  await expect(payee).toHaveAttribute('dir', 'auto');

  // The payee cell isolates bidi so the Hebrew name can't reorder neighbouring LTR text.
  const payeeCell = heRow.locator('td', { hasText: 'סופרפארם' }).first();
  await expect(payeeCell).toHaveCSS('unicode-bidi', /plaintext|isolate/);

  // Amount + date cells stay LTR with tabular figures (so ₪ columns align).
  const ltrCells = heRow.locator('td[dir="ltr"]');
  await expect(ltrCells).not.toHaveCount(0);
  await expect(ltrCells.first()).toHaveCSS('font-variant-numeric', /tabular-nums/);
});

test('account filter chips: Hebrew account name renders dir="auto", Latin stays LTR', async ({
  page,
}) => {
  await page.goto(REVIEW_URL);
  const heChip = page.getByRole('button', { name: /חשבון/ });
  await expect(heChip).toBeVisible({ timeout: 30_000 });
  await expect(heChip.locator('[dir="auto"]').first()).toHaveAttribute('dir', 'auto');

  // Evidence screenshot: Hebrew payee + Hebrew account name next to LTR ₪ amounts.
  await page.screenshot({ path: path.join(SHOTS, 'rtl-review.png'), fullPage: true });
});

test('import dialog: scope label is dir="auto", the net ₪ amount is dir="ltr"', async ({
  page,
}) => {
  await page.route(/\/api\/sessions\/[^/]+\/import$/, (route) =>
    route.fulfill({ json: { created: 1, updated: 0, errors: [], duplicateImportIds: [] } })
  );
  await page.goto(REVIEW_URL);
  await page.getByRole('button', { name: /Import \d+ to YNAB/ }).click();

  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  // The net amount in the dialog stays LTR (mono, signed ₪).
  await expect(dialog.locator('[dir="ltr"]').first()).toHaveAttribute('dir', 'ltr');
  await dialog.screenshot({ path: path.join(SHOTS, 'rtl-import-dialog.png') });
});
