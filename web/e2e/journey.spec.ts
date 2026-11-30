import { test, expect } from '@playwright/test';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { blockRealSync } from './block-real-sync';
import { SESSIONS_DIR, sessionFile, seedAccounts, clearAccounts } from './e2e-root';
import { seedNewRows, seedPendingRows } from './seed-rows';

/**
 * Journey e2e: Dashboard → Sync → Review → (import) → calm Dashboard.
 *
 * Self-seeds a synthetic config + sessions (backed up/restored like
 * dashboard.spec.ts) and drives the real dev server on :3141. The close-the-loop
 * test flips the work sessions to `imported` on disk between Review and the
 * return home — standing in for the import writing server truth — then
 * asserts the dashboard's re-fetch shows those accounts fresh (no client-state
 * mutation; the dashboard reflects disk state only).
 */

// Never let a reused real-flavored server drive real banks (see block-real-sync.ts).
test.beforeEach(async ({ page }) => blockRealSync(page));

const now = Date.now();
const HOUR = 60 * 60 * 1000;
const iso = (msAgo: number): string => new Date(now - msAgo).toISOString();

const ID = {
  work1: 'e2ed0004-aaaa-aaaa-aaaa-aaaaaaaaaaa1', // visaCal card, has work
  work2: 'e2ed0004-bbbb-bbbb-bbbb-bbbbbbbbbbb2', // max card, has work
  fresh: 'e2ed0004-cccc-cccc-cccc-ccccccccccc3', // hapoalim bank, imported → no work
  never: 'e2ed0004-dddd-dddd-dddd-ddddddddddd4', // oneZero bank, no session → no work
};

const accountsConfig = {
  budgetName: 'E2E Journey Budget',
  mappings: [
    {
      ynabAccountId: ID.fresh,
      ynabAccountName: 'Poalim - Fresh',
      provider: 'hapoalim',
      owner: 'Shared',
      kind: 'bank',
    },
    {
      ynabAccountId: ID.never,
      ynabAccountName: 'OneZero - Never',
      provider: 'oneZero',
      owner: 'Shared',
      kind: 'bank',
    },
    {
      ynabAccountId: ID.work1,
      ynabAccountName: 'Visa - Work',
      provider: 'visaCal',
      owner: 'Alex',
      kind: 'card',
    },
    {
      ynabAccountId: ID.work2,
      ynabAccountName: 'Max - Work',
      provider: 'max',
      owner: 'Sam',
      kind: 'card',
    },
  ],
};

function session(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'x',
    createdAt: iso(2 * HOUR),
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
  session({
    id: 'e2e-jrny-work1',
    ynabAccountId: ID.work1,
    ynabAccountName: 'Visa - Work',
    provider: 'visaCal',
    status: 'pending_review',
    stats: { totalFetched: 10, matched: 6, pendingMatches: 1, new: 3, skipped: 0 },
    newTransactions: seedNewRows('jrny-work1', 3),
    pendingUpdates: seedPendingRows('jrny-work1', 1),
  }),
  session({
    id: 'e2e-jrny-work2',
    ynabAccountId: ID.work2,
    ynabAccountName: 'Max - Work',
    provider: 'max',
    status: 'pending_review',
    stats: { totalFetched: 8, matched: 6, pendingMatches: 0, new: 2, skipped: 0 },
    newTransactions: seedNewRows('jrny-work2', 2),
  }),
  session({
    id: 'e2e-jrny-fresh',
    ynabAccountId: ID.fresh,
    ynabAccountName: 'Poalim - Fresh',
    provider: 'hapoalim',
    createdAt: iso(HOUR),
    status: 'imported',
    stats: { totalFetched: 5, matched: 5, pendingMatches: 0, new: 0, skipped: 0 },
  }),
];

async function writeSession(s: Record<string, unknown>): Promise<void> {
  await writeFile(sessionFile(s.id as string), JSON.stringify(s, null, 2), 'utf8');
}

test.beforeEach(async () => {
  // Re-seed fresh before each test so flips from one test don't leak into the next.
  await mkdir(SESSIONS_DIR, { recursive: true });
  await seedAccounts(accountsConfig);
  for (const s of SESSIONS) await writeSession(s);
});

test.afterEach(async () => {
  for (const s of SESSIONS) await rm(sessionFile(s.id as string), { force: true });
  await clearAccounts();
});

test('full journey: sync all → /sync → review scoped to work accounts → import → fresh dashboard', async ({
  page,
}) => {
  await page.goto('/');

  // Kick off the sync.
  await page.getByRole('button', { name: /Sync all accounts/ }).click();
  await expect(page).toHaveURL(/\/sync$/);

  // Watch the (simulated) pipeline finish, then take the Review CTA.
  const reviewCta = page.getByRole('button', { name: /Review \d+ transactions/ });
  await expect(reviewCta).toBeVisible({ timeout: 20_000 });
  // 3 new + 1 pending (work1) + 2 new (work2) = 6 transactions to review.
  await expect(reviewCta).toHaveText(/Review 6 transactions/);
  await reviewCta.click();

  // Scope arrives in the URL, containing exactly the two accounts with work.
  await expect(page).toHaveURL(/\/review\?accounts=/);
  const scope = (new URL(page.url()).searchParams.get('accounts') ?? '').split(',');
  expect(scope.sort()).toEqual([ID.work1, ID.work2].sort());
  // Real Review screen: the context header reports the scoped account count.
  // (The fixtures carry rows that agree with their stats → "6 transactions · 2 accounts".)
  await expect(page.getByRole('heading', { level: 1 })).toContainText('2 accounts');

  // Stand in for a real import: mark the work sessions imported on disk.
  // (The footer import is disabled here — these fixtures have no approved rows — so
  // the disk flip + a plain return home stands in for the import writing server truth;
  // the real cross-account import flow is covered by review-merge.spec.ts.)
  await writeSession({ ...SESSIONS[0], status: 'imported' });
  await writeSession({ ...SESSIONS[1], status: 'imported' });

  // Close the loop via the header's Back action. The dashboard re-fetches
  // /api/dashboard (server truth) on mount.
  await page.getByRole('button', { name: 'Back to dashboard' }).click();
  await expect(page).toHaveURL(/\/$/);

  // The just-imported accounts now read fresh; no account is left "to review"
  // (^\d+ to review$ targets the pills, not the summary card's "… to review" label).
  // The OneZero account was never synced, so the headline names it, as the
  // "accounts need syncing" tile counts it; it never says everything is in sync.
  const headline = page.getByRole('heading', { level: 1 });
  await expect(headline).toContainText('1 account needs syncing.');
  await expect(headline).not.toContainText("Everything's in sync");
  await expect(page.getByText(/^\d+ to review$/)).toHaveCount(0);
  const api = await page.request.get('/api/dashboard').then((r) => r.json());
  const byId = Object.fromEntries(
    (api.accounts as Array<{ id: string; state: string }>).map((a) => [a.id, a.state])
  );
  expect(byId[ID.work1]).toBe('fresh');
  expect(byId[ID.work2]).toBe('fresh');
  expect(byId[ID.never]).toBe('stale');
});

test('syncing a no-work account routes back to the dashboard (not to review)', async ({ page }) => {
  await page.goto('/');

  // The bank group (no-work accounts) renders the per-account Sync icon first.
  await page.getByRole('button', { name: 'Sync this account' }).first().click();
  await expect(page).toHaveURL(/\/sync$/);

  // On completion the CTA (nothing new: no review count) routes home — no work.
  const cta = page.getByRole('button', { name: 'Nothing new · back to dashboard' });
  await expect(cta).toBeVisible({ timeout: 20_000 });
  await cta.click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('button', { name: /Sync all accounts/ })).toBeVisible();
});

test('a direct visit to /sync (no plan) redirects to the dashboard', async ({ page }) => {
  await page.goto('/sync');
  await page.waitForURL((url) => url.pathname === '/', { timeout: 10_000 });
  await expect(page.getByRole('button', { name: /Sync all accounts/ })).toBeVisible();
});
