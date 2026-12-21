import { test, expect } from '@playwright/test';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { SESSIONS_DIR, sessionFile } from './e2e-root';
import { blockRealSync } from './block-real-sync';

test.beforeEach(async ({ page }) => blockRealSync(page));

// The dev server (cwd = web/) reads sessions from <projectRoot>/data/sessions
// (see web/src/lib/session-store.ts getSessionsDir). web/e2e -> ../../ = root.
const FIXTURE_ID = 'e2e-fixture-oneZero';
const FIXTURE_PATH = sessionFile(FIXTURE_ID);
const SHOT_PATH = path.resolve(__dirname, '..', 'test-results', 'session-card.png');

// A complete, valid SyncSession so listSyncSessions() can derive a summary.
// oneZero + a Hebrew (RTL) account name exercise the tile fix and bidi handling.
const fixtureSession = {
  id: FIXTURE_ID,
  createdAt: '2026-05-30T10:00:00.000Z',
  provider: 'oneZero',
  ynabAccountId: '00000000-0000-0000-0000-000000000000',
  ynabAccountName: 'חשבון עו"ש',
  fetchDateRange: { start: '2026-05-01', end: '2026-05-30' },
  stats: { totalFetched: 10, matched: 4, pendingMatches: 1, new: 3, skipped: 2 },
  newTransactions: [],
  pendingUpdates: [],
  skippedTransactions: [],
  categories: [],
  payeeCategoryMap: [],
  existingPayees: [],
  status: 'pending_review',
};

test.beforeAll(async () => {
  await mkdir(SESSIONS_DIR, { recursive: true });
  await writeFile(FIXTURE_PATH, JSON.stringify(fixtureSession, null, 2), 'utf8');
});

test.afterAll(async () => {
  await rm(FIXTURE_PATH, { force: true });
});

test('restyled session card renders and links to review', async ({ page }) => {
  // The session list moved to /sessions (/ is the dashboard).
  await page.goto('/sessions');

  const card = page.locator(`a[href="/session/${FIXTURE_ID}"]`);
  await expect(card).toBeVisible({ timeout: 30_000 });

  // provider monogram tile (OZ) + RTL account name + status badge
  await expect(card).toContainText('OZ');
  await expect(card).toContainText('חשבון עו"ש');
  await expect(card).toContainText('4 to review');

  // screenshot artifact for visual sign-off
  await card.screenshot({ path: SHOT_PATH });

  // clicking the card opens the session review
  await card.click();
  await expect(page).toHaveURL(new RegExp(`/session/${FIXTURE_ID}$`));
});
