import { test, expect } from '@playwright/test';
import { clearLedger, readLedger, readSession, removeSession, seedSession } from './e2e-root';
import { blockRealSync } from './block-real-sync';

test.beforeEach(async ({ page }) => blockRealSync(page));

/**
 * The stuck-review regression (VISA-7102): every row rejected → nothing to import →
 * before the fix there was NO way to end the review, so the session stayed
 * `pending_review` and the dashboard kept flagging the account forever.
 *
 * Unlike the import specs, this flow never touches YNAB — closing only writes local
 * files — so the close endpoint runs FOR REAL here. It also pins the second half of the
 * contract (Skip = Ignore, 2026-09-30): the SKIPPED rows are recorded as ignores in the
 * decisions ledger, so the next sync holds them out of review. The ledger is the e2e
 * project root's own (web/e2e/e2e-root.ts), so the spec simply empties it around each test.
 */
const ID = 'e2e-finish-review';
const ACCT = 'ffffffff-0000-0000-0000-000000000000';

const YNAB_TX_ID = 'aa000007-0000-0000-0000-000000000001_2026-07-18';

// Both pending updates already SKIPPED — the exact state the bug leaves you in.
const session = {
  id: ID,
  createdAt: '2026-07-25T04:20:00.000Z',
  provider: 'visaCal',
  ynabAccountId: ACCT,
  ynabAccountName: 'VISA - 7102 (S)',
  fetchDateRange: { start: '2026-06-25', end: '2026-07-25' },
  stats: { totalFetched: 8, matched: 6, pendingMatches: 2, new: 0, skipped: 0 },
  newTransactions: [],
  pendingUpdates: [
    {
      rowId: 'upd-1',
      provider: {
        date: '2026-07-19',
        amount: -187.36,
        description: 'פרטנר',
        identifier: '30000000950',
        type: 'normal',
      },
      ynabTransaction: {
        id: YNAB_TX_ID,
        date: '2026-07-18',
        amount: -191330,
        payee_name: 'פרטנר',
        memo: '',
        import_id: null,
        cleared: 'uncleared',
      },
      payeeName: 'פרטנר',
      categorySuggestion: null,
      categoryId: null,
      categoryName: null,
      memo: null,
      reviewStatus: 'skipped',
    },
    {
      rowId: 'upd-2',
      provider: {
        date: '2026-07-19',
        amount: -6.45,
        description: 'פרטנר',
        identifier: '30000000949',
        type: 'normal',
      },
      ynabTransaction: {
        id: 'cc000002-0000-0000-0000-000000000002_2026-07-18',
        date: '2026-07-18',
        amount: -17880,
        payee_name: 'פרטנר',
        memo: 'e-sim',
        import_id: null,
        cleared: 'uncleared',
      },
      payeeName: 'פרטנר',
      categorySuggestion: null,
      categoryId: null,
      categoryName: null,
      memo: null,
      reviewStatus: 'skipped',
    },
  ],
  skippedTransactions: [],
  categories: [
    {
      groupName: 'Everyday',
      groupId: 'g1',
      categories: [{ id: 'c1', name: 'Groceries', fullName: 'Everyday: Groceries' }],
    },
  ],
  payeeCategoryMap: [],
  existingPayees: ['פרטנר'],
  status: 'pending_review',
};

const REVIEW_URL = `/review?accounts=${ACCT}`;

test.beforeEach(async () => {
  // Fresh fixture per test — the close endpoint really rewrites it.
  await seedSession(ID, session);
  await clearLedger();
});

/** This spec's ignores, as the real close route wrote them into the e2e root's ledger. */
async function ourIgnores(): Promise<Array<{ ynabAccountId: string; ynabTransactionId?: string }>> {
  const ledger = (await readLedger()) as {
    ignored?: Array<{ ynabAccountId: string; ynabTransactionId?: string }>;
  } | null;
  return (ledger?.ignored ?? []).filter((e) => e.ynabAccountId === ACCT);
}

// The whole ledger lives under the e2e root and belongs to this suite: start and end empty.
test.afterEach(async () => {
  await clearLedger();
});

test.afterAll(async () => {
  await removeSession(ID);
});

test('a review with every row rejected can be finished, and the account goes calm', async ({
  page,
}) => {
  await page.goto(REVIEW_URL);

  // Nothing is approved → the footer offers Finish review instead of a dead Import button.
  await expect(page.getByRole('button', { name: /Import \d+ to YNAB/ })).toHaveCount(0);
  const finish = page.getByRole('button', { name: 'Finish review' });
  await expect(finish).toBeEnabled();

  await finish.click();

  // The confirmation says plainly that the ignored rows won't come back.
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText(/2 transactions you ignored won.t be offered again/i);
  await expect(dialog).not.toContainText(/offered again on the next sync/i);

  await dialog.getByRole('button', { name: 'Finish review' }).click();

  // Close the loop: back on the dashboard, with the session marked done on disk.
  await page.waitForURL('**/');
  const saved = (await readSession(ID)) as typeof session;
  expect(saved.status).toBe('closed');
});

test('finishing records the skipped rows as IGNORES — Skip means never offer again', async ({
  page,
}) => {
  await page.goto(REVIEW_URL);
  await page.getByRole('button', { name: 'Finish review' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Finish review' }).click();
  await page.waitForURL('**/');

  // Both rows were skipped pending updates, so each ignore names its YNAB row.
  const ours = await ourIgnores();
  expect(ours.map((e) => e.ynabTransactionId).sort()).toEqual(
    [YNAB_TX_ID, 'cc000002-0000-0000-0000-000000000002_2026-07-18'].sort()
  );
});

test('re-entering the scope after finishing shows nothing left to review', async ({ page }) => {
  await page.goto(REVIEW_URL);
  await page.getByRole('button', { name: 'Finish review' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Finish review' }).click();
  await page.waitForURL('**/');

  // A closed session is no longer loaded by the review screen.
  await page.goto(REVIEW_URL);
  await expect(page.getByText('Nothing to review')).toBeVisible();
});
