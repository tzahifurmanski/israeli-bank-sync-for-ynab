import { test, expect } from '@playwright/test';
import path from 'node:path';
import { blockRealSync } from './block-real-sync';
import { seedAccounts, clearAccounts, seedSession, removeSession } from './e2e-root';
import { seedNewRows, seedPendingRows } from './seed-rows';

// The dev servers read config + sessions from the e2e project root (web/e2e/e2e-root.ts).
const SHOT_PATH = path.resolve(__dirname, '..', 'test-results', 'dashboard.png');

// Never let a reused real-flavored server drive real banks (see block-real-sync.ts).
test.beforeEach(async ({ page }) => blockRealSync(page));
// createdAt is relative to real "now" because the API joins with Date.now();
// hard-coded dates would drift across days.
const now = Date.now();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const iso = (msAgo: number): string => new Date(now - msAgo).toISOString();

// Synthetic account ids, UUID-shaped: config/accounts.json is checked against its schema (DECISIONS #122).
const ID = {
  review: 'e2ed0001-aaaa-aaaa-aaaa-aaaaaaaaaaa1',
  fresh: 'e2ed0001-bbbb-bbbb-bbbb-bbbbbbbbbbb2',
  stale: 'e2ed0001-cccc-cccc-cccc-ccccccccccc3',
  never: 'e2ed0001-dddd-dddd-dddd-ddddddddddd4',
};

// One account per dashboard state; 2 banks + 2 cards.
const accountsConfig = {
  budgetName: 'E2E Budget',
  mappings: [
    {
      ynabAccountId: ID.review,
      ynabAccountName: 'Visa - Review',
      provider: 'visaCal',
      owner: 'Alex',
      kind: 'card',
    },
    {
      ynabAccountId: ID.fresh,
      ynabAccountName: 'Poalim - Fresh',
      provider: 'hapoalim',
      owner: 'Shared',
      kind: 'bank',
    },
    {
      ynabAccountId: ID.stale,
      ynabAccountName: 'Max - Stale',
      provider: 'max',
      owner: 'Sam',
      kind: 'card',
    },
    {
      ynabAccountId: ID.never,
      ynabAccountName: 'OneZero - Never',
      provider: 'oneZero',
      owner: 'Shared',
      kind: 'bank',
    },
  ],
};

function session(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'x',
    createdAt: iso(HOUR),
    provider: 'max',
    ynabAccountId: 'x',
    ynabAccountName: 'x',
    fetchDateRange: { start: '2026-05-01', end: '2026-05-30' },
    stats: { totalFetched: 0, matched: 0, pendingMatches: 0, new: 0, skipped: 0 },
    newTransactions: [],
    pendingUpdates: [],
    skippedTransactions: [],
    categories: [],
    payeeCategoryMap: [],
    existingPayees: [],
    status: 'pending_review',
    ...over,
  };
}

const SESSIONS = [
  // review: pending 3+2 = 5, 2h ago
  session({
    id: 'e2e-dash-review',
    ynabAccountId: ID.review,
    ynabAccountName: 'Visa - Review',
    provider: 'visaCal',
    createdAt: iso(2 * HOUR),
    status: 'pending_review',
    stats: { totalFetched: 8, matched: 3, pendingMatches: 2, new: 3, skipped: 0 },
    newTransactions: seedNewRows('dash-review', 3),
    pendingUpdates: seedPendingRows('dash-review', 2),
  }),
  // fresh: imported, 1h ago, 0 pending
  session({
    id: 'e2e-dash-fresh',
    ynabAccountId: ID.fresh,
    ynabAccountName: 'Poalim - Fresh',
    provider: 'hapoalim',
    createdAt: iso(HOUR),
    status: 'imported',
    stats: { totalFetched: 5, matched: 5, pendingMatches: 0, new: 0, skipped: 0 },
  }),
  // stale: old (3d) pending_review with 0 pending
  session({
    id: 'e2e-dash-stale',
    ynabAccountId: ID.stale,
    ynabAccountName: 'Max - Stale',
    provider: 'max',
    createdAt: iso(3 * DAY),
    status: 'pending_review',
    stats: { totalFetched: 4, matched: 4, pendingMatches: 0, new: 0, skipped: 0 },
  }),
  // never: no session for ID.never
];

test.beforeAll(async () => {
  // Install the synthetic config + sessions under the e2e project root (never the checkout's).
  await seedAccounts(accountsConfig);
  for (const s of SESSIONS) await seedSession(s.id as string, s);
});

test.afterAll(async () => {
  for (const s of SESSIONS) await removeSession(s.id as string);
  await clearAccounts();
});

test('dashboard renders accounts grouped by kind with correct states', async ({ page }) => {
  await page.goto('/');

  // Hero pending total (3+2 from the single review account).
  await expect(page.getByRole('heading', { level: 1 })).toContainText('5 transactions');

  // Bank/Card groups present.
  await expect(page.getByText('Bank accounts')).toBeVisible();
  await expect(page.getByText('Credit cards')).toBeVisible();

  // All four account rows render.
  for (const name of ['Visa - Review', 'Poalim - Fresh', 'Max - Stale', 'OneZero - Never']) {
    await expect(page.getByText(name, { exact: true })).toBeVisible();
  }

  // State pills (exact — "Up to date" would otherwise also match the summary
  // card's "accounts up to date" sub-text).
  await expect(page.getByText('5 to review', { exact: true })).toBeVisible();
  await expect(page.getByText('Up to date', { exact: true })).toBeVisible();
  await expect(page.getByText('Needs sync', { exact: true }).first()).toBeVisible();

  // Owner pills.
  await expect(page.getByText('Alex').first()).toBeVisible();
  await expect(page.getByText('Sam').first()).toBeVisible();
  await expect(page.getByText('Shared').first()).toBeVisible();

  // UI count cross-checks the API; the synthetic config yields exactly 4 accounts.
  const api = await page.request.get('/api/dashboard').then((r) => r.json());
  expect(api.accounts).toHaveLength(4);
  const apiPending = (api.accounts as Array<{ state: string; pending: number }>)
    .filter((a) => a.state === 'review')
    .reduce((sum, a) => sum + a.pending, 0);
  expect(apiPending).toBe(5);
  const neverAcct = (api.accounts as Array<{ name: string; lastSync: string; state: string }>).find(
    (a) => a.name === 'OneZero - Never'
  );
  expect(neverAcct?.lastSync).toBe('never');
  expect(neverAcct?.state).toBe('stale');

  await page.screenshot({ path: SHOT_PATH, fullPage: true });
});

test('Review CTA navigates to /review?accounts=', async ({ page }) => {
  await page.goto('/');
  await page
    .getByRole('button', { name: /Review/ })
    .first()
    .click();
  await expect(page).toHaveURL(/\/review\?accounts=/);
});

test('Sync all navigates to /sync', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Sync all accounts/ }).click();
  await expect(page).toHaveURL(/\/sync/);
});

test('months dropdown defaults to 1 month; picking 3 months confirms, then syncs', async ({
  page,
}) => {
  await page.goto('/');
  const months = page.getByRole('combobox', { name: 'Months to sync' });
  await expect(months).toBeVisible();
  await expect(months).toHaveText('1 month');
  await months.click();
  await page.getByRole('option', { name: '3 months' }).click();
  await expect(months).toHaveText('3 months');
  // Simulated runner (no NEXT_PUBLIC_REAL_SYNC) — safe to launch.
  await page.getByRole('button', { name: /Sync all accounts/ }).click();
  // Over 1 month asks first and names the window. Cancel stays on the dashboard, and the
  // months dropdown still opens afterwards (jsdom can't show this — see web/vitest.setup.ts).
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText('Sync all accounts for the last 3 months?');
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeHidden();
  await expect(page).toHaveURL(/\/$/);
  await months.click();
  await expect(page.getByRole('option', { name: '3 months' })).toBeVisible();
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: /Sync all accounts/ }).click();
  await confirm.getByRole('button', { name: 'Sync 3 months' }).click();
  await expect(page).toHaveURL(/\/sync/);
});

// C3's per-account-months test used to live here, reaching across servers via
// an absolute `page.goto('http://localhost:3142/')` while nominally staying
// in this file's `chromium` project — review-batch moved it to
// `dashboard-months.realsync.spec.ts` (`chromium-realsync` project) so the
// file/project honestly match the server it drives.
