import { test, expect } from '@playwright/test';
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { SESSIONS_DIR, sessionFile } from './e2e-root';
import { blockRealSync } from './block-real-sync';

test.beforeEach(async ({ page }) => blockRealSync(page));

/* Categorize one row of a repeated merchant + Approve → the other still-uncategorized rows
   for the same expense are filled in, stay pending, and can be undone from the toast. */

// The dev server (cwd = web/) reads sessions from <projectRoot>/data/sessions.
const FIXTURE_ID = 'e2e-fixture-category-propagation';
const FIXTURE_PATH = sessionFile(FIXTURE_ID);

const GROCERIES = 'Everyday: Groceries';

/** An uncategorized row for the repeated merchant. */
const bee = (rowId: string, date: string, amount: number) => ({
  rowId,
  provider: { date, amount, description: 'בי דראגסטורס 4412', type: 'normal' },
  payeeName: 'בי דראגסטורס 4412',
  payeeAutoResolved: false,
  categorySuggestion: null,
  categoryId: null,
  categoryName: null,
  memo: null,
  reviewStatus: 'pending',
});

const fixtureSession = {
  id: FIXTURE_ID,
  createdAt: '2026-07-20T10:00:00.000Z',
  provider: 'visaCal',
  ynabAccountId: '00000000-0000-0000-0000-0000000000cp',
  ynabAccountName: 'VISA - 7102',
  fetchDateRange: { start: '2026-05-01', end: '2026-07-31' },
  stats: { totalFetched: 5, matched: 0, pendingMatches: 0, new: 5, skipped: 0 },
  newTransactions: [
    bee('n1', '2026-07-19', -31.9),
    bee('n2', '2026-06-14', -58.4),
    bee('n3', '2026-05-11', -22.5), // the row the user will categorize + approve
    {
      // Same merchant, but the user already chose a category → must NOT be overwritten.
      ...bee('n4', '2026-05-02', -12.3),
      categoryId: 'c2',
      categoryName: 'Everyday: Dining',
    },
    {
      // Unrelated merchant → must stay uncategorized.
      ...bee('n5', '2026-05-01', -80),
      provider: { date: '2026-05-01', amount: -80, description: 'סופר פארם', type: 'normal' },
      payeeName: 'סופר פארם',
    },
  ],
  pendingUpdates: [],
  skippedTransactions: [],
  categories: [
    {
      groupName: 'Everyday',
      groupId: 'g1',
      categories: [
        { id: 'c1', name: 'Groceries', fullName: GROCERIES },
        { id: 'c2', name: 'Dining', fullName: 'Everyday: Dining' },
      ],
    },
  ],
  payeeCategoryMap: [],
  existingPayees: [],
  status: 'pending_review',
};

async function seed() {
  await mkdir(SESSIONS_DIR, { recursive: true });
  await writeFile(FIXTURE_PATH, JSON.stringify(fixtureSession, null, 2), 'utf8');
}

/** The on-disk row, so we can prove the fill was persisted and not just optimistic. */
async function diskRow(rowId: string) {
  const raw = JSON.parse(await readFile(FIXTURE_PATH, 'utf8'));
  return raw.newTransactions.find((t: { rowId: string }) => t.rowId === rowId);
}

const row = (rowId: string) => `tr[data-row-id="${rowId}"]`;

test.beforeEach(seed);
test.afterAll(async () => {
  await rm(FIXTURE_PATH, { force: true });
});

test('approving a categorized row fills the other rows for the same expense', async ({ page }) => {
  await page.goto(`/session/${FIXTURE_ID}`);
  await expect(page.locator(row('n3'))).toBeVisible({ timeout: 30_000 });

  // Siblings start empty; Approve is gated until a category is set.
  await expect(page.locator(row('n1')).getByText('Select category...')).toBeVisible();
  await expect(page.locator(`${row('n1')} button[aria-label="Approve"]`)).toBeDisabled();

  // Categorize ONE row…
  await page.locator(row('n3')).getByText('Select category...').click();
  await page.getByRole('dialog').getByRole('option', { name: GROCERIES }).click();
  await expect(page.locator(row('n3')).getByText(GROCERIES)).toBeVisible();

  // …and approve it.
  await page.locator(`${row('n3')} button[aria-label="Approve"]`).click();

  // The other uncategorized rows for the same expense are filled, with the "Same payee" chip.
  for (const id of ['n1', 'n2']) {
    await expect(page.locator(row(id)).getByText(GROCERIES)).toBeVisible();
    await expect(page.locator(row(id)).getByText('Same payee')).toBeVisible();
  }

  // They are SUGGESTED, not decided: still pending (an approved row would offer "Unapprove").
  await expect(page.locator(`${row('n1')} button[aria-label="Approve"]`)).toBeEnabled();
  await expect(page.locator(`${row('n2')} button[aria-label="Approve"]`)).toBeVisible();

  // A category the user already chose is never overwritten…
  await expect(page.locator(row('n4')).getByText('Everyday: Dining')).toBeVisible();
  // …and an unrelated merchant is left alone.
  await expect(page.locator(row('n5')).getByText('Select category...')).toBeVisible();

  // Persisted to disk, not just optimistic local state. Wait for EVERY fill: they are written
  // one PATCH at a time (n1, then n2), and a write still in flight when this test ends can land
  // after the next test's seed and bring this test's state back (CI, 2026-11-15).
  for (const id of ['n1', 'n2']) {
    await expect.poll(async () => (await diskRow(id)).categoryId).toBe('c1');
  }
  expect((await diskRow('n1')).categorySuggestion.source).toBe('session_learned');
  expect((await diskRow('n5')).categoryId).toBeNull();

  // A propagated category is a fuzzy match, not YNAB-backed history, so the filled rows stay
  // in the triage queue to be looked at — that is what `confidence: 'medium'` buys, and it is
  // what keeps "Approve All" (which sweeps every approvable pending row) honest.
  expect((await diskRow('n1')).categorySuggestion.confidence).toBe('medium');
  await page.getByRole('button', { name: /^Needs Review/ }).click();
  for (const id of ['n1', 'n2']) {
    await expect(page.locator(row(id))).toBeVisible();
  }
});

test('the toast and keyboard restore review statuses on disk', async ({ page }) => {
  await page.goto(`/session/${FIXTURE_ID}`);
  const source = page.locator(row('n4'));
  await source.getByRole('button', { name: 'Ignore', exact: true }).click();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText('Restored 1', { exact: true })).toBeVisible();
  expect((await diskRow('n4')).reviewStatus).toBe('pending');

  await source.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText('Approved 1', { exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => (await diskRow('n4')).reviewStatus).toBe('pending');
});

test('the toast undoes the whole propagation', async ({ page }) => {
  await page.goto(`/session/${FIXTURE_ID}`);
  await expect(page.locator(row('n3'))).toBeVisible({ timeout: 30_000 });

  await page.locator(row('n3')).getByText('Select category...').click();
  await page.getByRole('dialog').getByRole('option', { name: GROCERIES }).click();
  await page.locator(`${row('n3')} button[aria-label="Approve"]`).click();

  const toast = page.getByText(`Applied ${GROCERIES} to 2 more transactions`);
  await expect(toast).toBeVisible();

  // Approval has its own Undo. Exercise the propagation action specifically. The two notices come
  // in either order and the later one covers the other: wait for both, then fan the stack out.
  await expect(page.getByText('Approved 1', { exact: true })).toBeVisible();
  await page.locator('[data-sonner-toast][data-front="true"]').hover();
  await page
    .locator('[data-sonner-toast]')
    .filter({ has: toast })
    .getByRole('button', { name: 'Undo' })
    .click();

  for (const id of ['n1', 'n2']) {
    await expect(page.locator(row(id)).getByText('Select category...')).toBeVisible();
  }
  // The row the user actually categorized keeps its category.
  await expect(page.locator(row('n3')).getByText(GROCERIES)).toBeVisible();
  expect((await diskRow('n3')).reviewStatus).toBe('approved');

  // Undo's writes are not awaited: wait for both, so none lands after this file is removed.
  for (const id of ['n1', 'n2']) {
    await expect.poll(async () => (await diskRow(id)).categoryId).toBeNull();
  }
  expect((await diskRow('n1')).categorySuggestion).toBeNull();
});

/* The multi-month case the feature exists for is usually one account, but /review can span
   several — and there rowIds collide across sessions, so the fill must be gid-addressed. */

const ID_A = 'e2e-fixture-cp-a';
const ID_B = 'e2e-fixture-cp-b';
const ACCT_A = '00000000-0000-0000-0000-0000000000ca';
const ACCT_B = '00000000-0000-0000-0000-0000000000cb';
const PATH_A = sessionFile(ID_A);
const PATH_B = sessionFile(ID_B);

/** Both accounts carry the SAME merchant under the SAME session-local rowId ("n1"). */
const twinSession = (id: string, ynabAccountId: string, ynabAccountName: string) => ({
  ...fixtureSession,
  id,
  ynabAccountId,
  ynabAccountName,
  stats: { totalFetched: 1, matched: 0, pendingMatches: 0, new: 1, skipped: 0 },
  newTransactions: [bee('n1', '2026-07-19', -31.9)],
  pendingUpdates: [],
});

test.describe('multi-account review', () => {
  test.beforeEach(async () => {
    await writeFile(
      PATH_A,
      JSON.stringify(twinSession(ID_A, ACCT_A, 'VISA - 7102'), null, 2),
      'utf8'
    );
    await writeFile(
      PATH_B,
      JSON.stringify(twinSession(ID_B, ACCT_B, 'Isracard - 7105'), null, 2),
      'utf8'
    );
  });

  test.afterAll(async () => {
    await rm(PATH_A, { force: true });
    await rm(PATH_B, { force: true });
  });

  test('the fill crosses accounts and is addressed by gid', async ({ page }) => {
    await page.goto(`/review?accounts=${ACCT_A},${ACCT_B}`);

    const inA = `tr[data-row-id="${ID_A}::n1"]`;
    const inB = `tr[data-row-id="${ID_B}::n1"]`;
    await expect(page.locator(inA)).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(inB)).toBeVisible();

    await page.locator(inA).getByText('Select category...').click();
    await page.getByRole('dialog').getByRole('option', { name: GROCERIES }).click();
    await page.locator(`${inA} button[aria-label="Approve"]`).click();

    // The other ACCOUNT's row is filled, and stays pending.
    await expect(page.locator(inB).getByText(GROCERIES)).toBeVisible();
    await expect(page.locator(inB).getByText('Same payee')).toBeVisible();
    await expect(page.locator(`${inB} button[aria-label="Approve"]`)).toBeEnabled();

    // Written to the OTHER session's file — the category was re-resolved per session.
    await expect
      .poll(async () => JSON.parse(await readFile(PATH_B, 'utf8')).newTransactions[0].categoryId)
      .toBe('c1');
  });
});
