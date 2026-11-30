import { test, expect, type Page } from '@playwright/test';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { blockRealSync } from './block-real-sync';
import { SESSIONS_DIR, sessionFile, seedAccounts, clearAccounts } from './e2e-root';

/**
 * "real GO" full-journey e2e WITH REAL ROWS.
 *
 * `journey.spec.ts` proves the nav state machine + dashboard-truth re-fetch but
 * deliberately seeds EMPTY row arrays (Import disabled; status flipped on disk as
 * a stand-in). `review-merge.spec.ts` proves the cross-account merge + import
 * fan-out but starts at `/review` directly. NEITHER drives the COMPLETE journey
 * — Dashboard → Sync all → /sync → /review with real rows → Import dialog →
 * "All set!" → calm Dashboard. This spec fills exactly that gap.
 *
 * The YNAB write is stubbed at the `/api/sessions/:id/import` boundary (the
 * `review-merge.spec.ts` pattern) so a LOCAL `npx playwright test` never calls
 * `op`/YNAB. The route therefore never flips session status on disk, so — like
 * journey.spec — we reproduce the import's local effect (status → `imported`)
 * before returning home, to assert the close-the-loop calm dashboard.
 */

// Never let a reused real-flavored server drive real banks (see block-real-sync.ts).
test.beforeEach(async ({ page }) => blockRealSync(page));
const SHOTS = path.resolve(__dirname, '..', 'test-results');

// Freshness ('fresh' vs 'stale') is derived from a session's createdAt against the
// dev server's real wall clock, so "just synced" sessions MUST be recent (mirrors
// journey.spec.ts) — a hardcoded past date reads as 'stale'.
const NOW = Date.now();
const HOUR = 60 * 60 * 1000;
const recent = (msAgo: number): string => new Date(NOW - msAgo).toISOString();

const ID = {
  w1: 'e2ed0005-aaaa-aaaa-aaaa-aaaaaaaaaaa1', // oneZero, Hebrew name + Hebrew payee, has work
  w2: 'e2ed0005-bbbb-bbbb-bbbb-bbbbbbbbbbb2', // visaCal, has work (new + pending-update)
  fresh: 'e2ed0005-cccc-cccc-cccc-ccccccccccc3', // hapoalim, already imported → no work
};

const accountsConfig = {
  budgetName: 'E2E Journey-Import Budget',
  mappings: [
    {
      ynabAccountId: ID.fresh,
      ynabAccountName: 'Poalim - Fresh',
      provider: 'hapoalim',
      owner: 'Shared',
      kind: 'bank',
    },
    {
      ynabAccountId: ID.w1,
      ynabAccountName: 'חשבון עו"ש',
      provider: 'oneZero',
      owner: 'Shared',
      kind: 'bank',
    },
    {
      ynabAccountId: ID.w2,
      ynabAccountName: 'Visa - 7103',
      provider: 'visaCal',
      owner: 'Alex',
      kind: 'card',
    },
  ],
};

const cat = (id: string, name: string) => ({ id, name, fullName: `Everyday: ${name}` });

// Account W1 (oneZero): two pre-approved NEW rows — a Hebrew-payee outflow and an
// inflow (+₪) — so the table exercises RTL payee + signed amounts.
const sessionW1 = {
  id: 'e2e-jimp-w1',
  createdAt: recent(2 * HOUR),
  provider: 'oneZero',
  ynabAccountId: ID.w1,
  ynabAccountName: 'חשבון עו"ש',
  fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
  stats: { totalFetched: 2, matched: 0, pendingMatches: 0, new: 2, skipped: 0 },
  newTransactions: [
    {
      rowId: 'n1',
      provider: {
        date: '2026-05-28',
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
      reviewStatus: 'approved',
    },
    {
      rowId: 'n2',
      provider: { date: '2026-05-29', amount: 1200, description: 'SALARY', type: 'normal' },
      payeeName: 'מעסיק',
      payeeAutoResolved: true,
      categorySuggestion: {
        categoryId: 'ca2',
        categoryName: 'Income',
        source: 'payee_history',
        confidence: 'high',
        reason: 'Monthly',
      },
      categoryId: 'ca2',
      categoryName: 'Income',
      memo: null,
      reviewStatus: 'approved',
    },
  ],
  pendingUpdates: [],
  skippedTransactions: [],
  categories: [
    {
      groupName: 'Everyday',
      groupId: 'gA',
      categories: [cat('ca1', 'Groceries'), cat('ca2', 'Income')],
    },
  ],
  payeeCategoryMap: [],
  existingPayees: ['סופרפארם', 'מעסיק'],
  status: 'pending_review',
};

// Account W2 (visaCal): one pre-approved NEW row + one pre-approved PENDING-UPDATE.
const sessionW2 = {
  id: 'e2e-jimp-w2',
  createdAt: recent(2 * HOUR),
  provider: 'visaCal',
  ynabAccountId: ID.w2,
  ynabAccountName: 'Visa - 7103',
  fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
  stats: { totalFetched: 2, matched: 1, pendingMatches: 1, new: 1, skipped: 0 },
  newTransactions: [
    {
      rowId: 'n1', // collides with W1's n1 → exercises gid namespacing in the journey path too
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
  pendingUpdates: [
    {
      rowId: 'p1',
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

// A no-work, already-imported account so the dashboard reads calm after import.
const sessionFresh = {
  id: 'e2e-jimp-fresh',
  createdAt: recent(1 * HOUR),
  provider: 'hapoalim',
  ynabAccountId: ID.fresh,
  ynabAccountName: 'Poalim - Fresh',
  fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
  stats: { totalFetched: 5, matched: 5, pendingMatches: 0, new: 0, skipped: 0 },
  newTransactions: [],
  pendingUpdates: [],
  skippedTransactions: [],
  categories: [],
  payeeCategoryMap: [],
  existingPayees: [],
  status: 'imported',
};

const SESSIONS = [sessionW1, sessionW2, sessionFresh];
const writeSession = (s: Record<string, unknown>) =>
  writeFile(sessionFile(s.id as string), JSON.stringify(s, null, 2), 'utf8');

test.beforeEach(async () => {
  await mkdir(SESSIONS_DIR, { recursive: true });
  await mkdir(SHOTS, { recursive: true });
  await seedAccounts(accountsConfig);
  for (const s of SESSIONS) await writeSession(s);
});

test.afterEach(async () => {
  for (const s of SESSIONS) await rm(sessionFile(s.id), { force: true });
  await clearAccounts();
});

/** Stub the YNAB write so a local run never calls op/YNAB; record the per-session fan-out. */
async function stubImport(page: Page): Promise<{ imports: string[] }> {
  const calls = { imports: [] as string[] };
  await page.route(/\/api\/sessions\/[^/]+\/import$/, async (route) => {
    calls.imports.push(route.request().url());
    await route.fulfill({ json: { created: 1, updated: 0, errors: [], duplicateImportIds: [] } });
  });
  return calls;
}

test('full journey with real rows: Dashboard → Sync all → /sync → /review → Import dialog → calm Dashboard', async ({
  page,
}) => {
  const calls = await stubImport(page);

  // 1) Dashboard shows work and offers the global sync.
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('waiting to review');
  await page.getByRole('button', { name: /Sync all accounts/ }).click();

  // 2) /sync runs the simulated pipeline to completion, then offers the Review CTA.
  await expect(page).toHaveURL(/\/sync$/);
  const reviewCta = page.getByRole('button', { name: /Review \d+ transactions/ });
  await expect(reviewCta).toBeVisible({ timeout: 20_000 });
  // W1: 2 new + 0 pending; W2: 1 new + 1 pending = 4 transactions to review.
  await expect(reviewCta).toHaveText(/Review 4 transactions/);
  await reviewCta.click();

  // 3) /review scoped to exactly the two work accounts; header counts 4 across 2.
  await expect(page).toHaveURL(/\/review\?accounts=/);
  const scope = (new URL(page.url()).searchParams.get('accounts') ?? '').split(',');
  expect(scope.sort()).toEqual([ID.w1, ID.w2].sort());
  const h1 = page.getByRole('heading', { level: 1 });
  await expect(h1).toContainText('4 transactions');
  await expect(h1).toContainText('2 accounts');

  // The colliding rowIds ('n1' in both sessions) survive as DISTINCT gid rows.
  await expect(page.locator(`tr[data-row-id="${sessionW1.id}::n1"]`)).toHaveCount(1);
  await expect(page.locator(`tr[data-row-id="${sessionW2.id}::n1"]`)).toHaveCount(1);
  // RTL Hebrew payee renders (dir handled per); a Hebrew + an inflow row exist.
  await expect(page.getByText('סופרפארם')).toBeVisible();

  // 4) Footer aggregates all four approved rows; open + confirm the import dialog.
  const importBtn = page.getByRole('button', { name: /Import 4 to YNAB/ });
  await expect(importBtn).toBeVisible();
  await importBtn.click();

  const dialog = page.getByRole('alertdialog');
  await expect(dialog.getByText('Import to YNAB')).toBeVisible();
  await dialog.getByRole('button', { name: /Import 4 Transactions/ }).click();

  // 5) One import POST per session (stubbed), then the success state.
  await expect(page.getByText('All set!')).toBeVisible({ timeout: 15_000 });
  expect(calls.imports.length).toBe(2);
  expect(calls.imports.some((u) => u.includes('/e2e-jimp-w1/'))).toBe(true);
  expect(calls.imports.some((u) => u.includes('/e2e-jimp-w2/'))).toBe(true);

  // The real route would flip status on disk; the stub didn't run it, so reproduce
  // that local effect (YNAB write stayed stubbed) to assert close-the-loop calm.
  await writeSession({ ...sessionW1, status: 'imported' });
  await writeSession({ ...sessionW2, status: 'imported' });

  // 6) Back to a calm dashboard: re-fetches /api/dashboard (server truth) on mount.
  await page.getByRole('button', { name: /Back to dashboard/ }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { level: 1 })).toContainText("Everything's in sync");
  await expect(page.getByText(/^\d+ to review$/)).toHaveCount(0);
  const api = await page.request.get('/api/dashboard').then((r) => r.json());
  const byId = Object.fromEntries(
    (api.accounts as Array<{ id: string; state: string }>).map((a) => [a.id, a.state])
  );
  expect(byId[ID.w1]).toBe('fresh');
  expect(byId[ID.w2]).toBe('fresh');
});
