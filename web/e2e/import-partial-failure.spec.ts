import { test, expect, type Page } from '@playwright/test';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { blockRealSync } from './block-real-sync';
import { SESSIONS_DIR, sessionFile, seedAccounts, clearAccounts } from './e2e-root';

/**
 * B4: multi-account cross-account import where ONE session's `/import` call
 * fails (500) while a sibling succeeds — and the harder case where EVERY
 * session fails, then a retry after the backend recovers succeeds.
 *
 * `journey-import.spec.ts` and `review-merge.spec.ts` both prove the HAPPY
 * per-session fan-out (`created:1` for every session). Neither proves the
 * dialog's partial-failure aggregation described in
 * `web/src/components/import/import-dialog.tsx`: a non-409 failure in
 * set-mode is pushed into `errors[]` rather than thrown, so the loop
 * continues to the remaining sessions — this spec is the first to exercise
 * that branch (and the all-fail → Retry → all-succeed recovery path).
 *
 * Starts directly at `/review?accounts=…` (the `review-merge.spec.ts`
 * pattern) rather than walking the Dashboard → Sync journey. Follows
 * `journey-import.spec.ts`'s per-test seed/backup/restore discipline
 * (beforeEach/afterEach) with fixture ids and an accounts.json backup
 * suffix unique to this file, so it cannot collide with a concurrently
 * seeded suite under `workers: 1`.
 *
 * MANDATORY: every test stubs `POST /api/sessions/:id/import` — an
 * unstubbed run would write to REAL YNAB using the fake-credentials dev
 * server's loaded token.
 */

test.beforeEach(async ({ page }) => blockRealSync(page));

const ID = {
  w1: 'e2ed0006-aaaa-aaaa-aaaa-aaaaaaaaaaa1', // oneZero — this one fails in test 1
  w2: 'e2ed0006-bbbb-bbbb-bbbb-bbbbbbbbbbb2', // visaCal — this one succeeds in test 1
};

const NAME = {
  w1: 'OneZero Checking',
  w2: 'Visa - 7103',
};

const accountsConfig = {
  budgetName: 'E2E Partial-Import-Failure Budget',
  mappings: [
    {
      ynabAccountId: ID.w1,
      ynabAccountName: NAME.w1,
      provider: 'oneZero',
      owner: 'Shared',
      kind: 'bank',
    },
    {
      ynabAccountId: ID.w2,
      ynabAccountName: NAME.w2,
      provider: 'visaCal',
      owner: 'Alex',
      kind: 'card',
    },
  ],
};

const cat = (id: string, name: string) => ({ id, name, fullName: `Everyday: ${name}` });

// One pre-approved NEW row per session — enough to make both sessions land in
// the dialog's `importIds` set (a session needs ≥1 approved row to be sent to
// `/import` at all; see `web/src/app/review/page.tsx`'s `importIds` split).
//
// `createdAt` is pinned (not `new Date()`) so processing order is deterministic:
// `listSyncSessions` sorts sessions DESCENDING by createdAt
// (`src/sync/session-writer.ts`), and that order survives unchanged through
// `fetchSessionsForReview` → `activeSessions` → `ImportDialog`'s `sessions`/`ids`
// (each stage filters/maps, never re-sorts). W1's createdAt is LATER than W2's,
// so W1 (the FAILING session) is processed FIRST — Test 1's "2 POSTs" assertion
// then genuinely proves the loop continues PAST a failure to a session that
// comes AFTER it, rather than merely reaching a session before it (which a
// break-on-failure regression would also do, since nothing follows the last
// session in the loop).
const sessionW1 = {
  id: 'e2e-pimp-w1',
  createdAt: '2026-05-30T12:00:00.000Z', // later → sorts/processes FIRST
  provider: 'oneZero',
  ynabAccountId: ID.w1,
  ynabAccountName: NAME.w1,
  fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
  stats: { totalFetched: 1, matched: 0, pendingMatches: 0, new: 1, skipped: 0 },
  newTransactions: [
    {
      rowId: 'n1',
      provider: {
        date: '2026-05-28',
        amount: -42.5,
        description: 'SUPER-PHARM TLV',
        type: 'normal',
      },
      payeeName: 'Super-Pharm',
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
      reviewStatus: 'approved',
    },
  ],
  pendingUpdates: [],
  skippedTransactions: [],
  categories: [{ groupName: 'Everyday', groupId: 'gA', categories: [cat('ca1', 'Groceries')] }],
  payeeCategoryMap: [],
  existingPayees: ['Super-Pharm'],
  status: 'pending_review',
};

const sessionW2 = {
  id: 'e2e-pimp-w2',
  createdAt: '2026-05-30T11:00:00.000Z', // earlier → sorts/processes SECOND
  provider: 'visaCal',
  ynabAccountId: ID.w2,
  ynabAccountName: NAME.w2,
  fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
  stats: { totalFetched: 1, matched: 0, pendingMatches: 0, new: 1, skipped: 0 },
  newTransactions: [
    {
      rowId: 'n1',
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

const SESSIONS = [sessionW1, sessionW2];
const writeSession = (s: Record<string, unknown>) =>
  writeFile(sessionFile(s.id as string), JSON.stringify(s, null, 2), 'utf8');

const REVIEW_URL = `/review?accounts=${ID.w1},${ID.w2}`;

test.beforeEach(async () => {
  await mkdir(SESSIONS_DIR, { recursive: true });
  await seedAccounts(accountsConfig);
  for (const s of SESSIONS) await writeSession(s);
});

test.afterEach(async () => {
  for (const s of SESSIONS) await rm(sessionFile(s.id), { force: true });
  await clearAccounts();
});

/**
 * Stub `POST /api/sessions/:id/import` so no local run ever calls YNAB.
 * `shouldFail(url)` decides per-request whether to return a 500 (matching the
 * route's real error shape — see `import-dialog.tsx`'s `data.error` read) or
 * a success payload matching the real route's response shape.
 */
async function stubImport(
  page: Page,
  shouldFail: (url: string) => boolean
): Promise<{ imports: string[] }> {
  const calls = { imports: [] as string[] };
  await page.route(/\/api\/sessions\/[^/]+\/import$/, async (route) => {
    const url = route.request().url();
    calls.imports.push(url);
    if (shouldFail(url)) {
      await route.fulfill({
        status: 500,
        json: { error: 'YNAB API error (500): internal' },
      });
    } else {
      await route.fulfill({
        json: { created: 1, updated: 0, errors: [], duplicateImportIds: [] },
      });
    }
  });
  return calls;
}

test('one session fails, the other succeeds → success screen reports the failure', async ({
  page,
}) => {
  const calls = await stubImport(page, (url) => url.includes(`/${sessionW1.id}/`));

  await page.goto(REVIEW_URL);
  const importBtn = page.getByRole('button', { name: /Import 2 to YNAB/ });
  await expect(importBtn).toBeVisible({ timeout: 30_000 });
  await importBtn.click();

  const dialog = page.getByRole('alertdialog');
  await expect(dialog.getByText('Import to YNAB')).toBeVisible();
  await dialog.getByRole('button', { name: /Import 2 Transactions/ }).click();

  // Overall success screen (W2 created a row), but the W1 failure is reported.
  await expect(page.getByText('All set!')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('1 failed')).toBeVisible();
  await expect(page.getByText(`${NAME.w1}: YNAB API error (500): internal`)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Back to dashboard' })).toBeVisible();

  // W1 (pinned createdAt, see fixture comment) is processed FIRST and W2
  // SECOND — so this proves the loop continued PAST W1's failure to reach a
  // session after it, not merely that it reached W1 before stopping (which a
  // break-on-failure regression would also produce, since nothing follows the
  // last session in the loop).
  expect(calls.imports.length).toBe(2);
  expect(calls.imports[0]).toContain(`/${sessionW1.id}/`);
  expect(calls.imports[1]).toContain(`/${sessionW2.id}/`);
});

test('all sessions fail → Import Failed; Retry after recovery succeeds', async ({ page }) => {
  let failAll = true;
  const calls = await stubImport(page, () => failAll);

  await page.goto(REVIEW_URL);
  const importBtn = page.getByRole('button', { name: /Import 2 to YNAB/ });
  await expect(importBtn).toBeVisible({ timeout: 30_000 });
  await importBtn.click();

  const dialog = page.getByRole('alertdialog');
  await expect(dialog.getByText('Import to YNAB')).toBeVisible();
  await dialog.getByRole('button', { name: /Import 2 Transactions/ }).click();

  // Zero successes among the failures → the harder 'error' phase, not 'success'.
  await expect(page.getByText('Import Failed')).toBeVisible({ timeout: 15_000 });
  const retryBtn = dialog.getByRole('button', { name: 'Retry' });
  await expect(retryBtn).toBeVisible();
  expect(calls.imports.length).toBe(2);

  // Backend recovers; Retry resets the dialog back to the confirming step.
  failAll = false;
  await retryBtn.click();
  await expect(dialog.getByText('Import to YNAB')).toBeVisible();
  await dialog.getByRole('button', { name: /Import 2 Transactions/ }).click();

  await expect(page.getByText('All set!')).toBeVisible({ timeout: 15_000 });
  expect(calls.imports.length).toBe(4);
});
