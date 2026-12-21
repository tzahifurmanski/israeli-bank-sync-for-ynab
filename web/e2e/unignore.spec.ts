import { test, expect } from '@playwright/test';
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { SESSIONS_DIR, sessionFile } from './e2e-root';
import { blockRealSync } from './block-real-sync';

test.beforeEach(async ({ page }) => blockRealSync(page));

/**
 * Skip = Ignore (2026-09-30): a row the user Skipped in a finished review is held in the next
 * session's collapsed "Ignored (N)" group instead of being offered — never silently gone. Un-ignore
 * puts it back into review. The restore endpoint only touches local files (the session and the
 * decisions ledger — no ledger entry exists for this fixture, so none is written), so it runs FOR
 * REAL here.
 */
const ID = 'e2e-unignore';

const row = (rowId: string, description: string, payeeName: string, amount: number) => ({
  rowId,
  provider: { date: '2026-09-06', amount, description, identifier: `id-${rowId}`, type: 'normal' },
  payeeName,
  payeeAutoResolved: false,
  categorySuggestion: null,
  categoryId: null,
  categoryName: null,
  memo: null,
  reviewStatus: 'pending',
});

const session = {
  id: ID,
  createdAt: '2026-09-30T08:00:00.000Z',
  provider: 'visaCal',
  ynabAccountId: 'eeeeeeee-0000-0000-0000-000000000000',
  ynabAccountName: 'VISA - 7103 (A)',
  fetchDateRange: { start: '2026-09-01', end: '2026-09-30' },
  stats: { totalFetched: 2, matched: 0, pendingMatches: 0, new: 1, skipped: 0, ignored: 1 },
  newTransactions: [row('new-1', 'WOLT', 'Wolt', -42)],
  pendingUpdates: [],
  ignoredRows: [
    {
      side: 'new',
      row: {
        ...row('new-2', 'דמי כרטיס בנק הפועלים מסטר', 'בנק הפועלים', 0),
        reviewStatus: 'skipped',
      },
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
  existingPayees: [],
  status: 'pending_review',
};

test.beforeEach(async () => {
  await mkdir(SESSIONS_DIR, { recursive: true });
  await writeFile(sessionFile(ID), JSON.stringify(session, null, 2), 'utf8');
});

test.afterAll(async () => {
  await rm(sessionFile(ID), { force: true });
});

test('an ignored row is listed, collapsed, and Un-ignore puts it back into review', async ({
  page,
}) => {
  await page.goto(`/session/${ID}`);

  // Collapsed by default: the count is there, the row is not in the table.
  const group = page.getByRole('button', { name: /Ignored \(1\)/ });
  await expect(group).toBeVisible();
  await expect(page.getByText('דמי כרטיס בנק הפועלים מסטר')).toHaveCount(0);

  await group.click();
  await page.getByRole('button', { name: 'Un-ignore בנק הפועלים' }).click();

  // Back in review: the group is gone and the row is in the table.
  await expect(page.getByRole('button', { name: /Ignored \(/ })).toHaveCount(0);
  await expect(page.locator('tr[data-row-id="new-2"]')).toBeVisible();

  const saved = JSON.parse(await readFile(sessionFile(ID), 'utf8')) as {
    newTransactions: Array<{ rowId: string; reviewStatus: string }>;
    ignoredRows: unknown[];
  };
  expect(saved.newTransactions.map((r) => [r.rowId, r.reviewStatus])).toEqual([
    ['new-1', 'pending'],
    ['new-2', 'pending'],
  ]);
  expect(saved.ignoredRows).toEqual([]);
});
