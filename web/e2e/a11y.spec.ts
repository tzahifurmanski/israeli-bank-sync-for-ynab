import { test, expect } from '@playwright/test';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { blockRealSync } from './block-real-sync';
import { SESSIONS_DIR, sessionFile, seedAccounts, clearAccounts } from './e2e-root';

/**
 * Accessibility guards: every icon-only control on the screens carries an explicit
 * aria-label, and keyboard navigation (use-keyboard-nav) drives the review table. Contrast,
 * the focus ring and reduced motion are checked on the CSS by `src/sync/theme-contrast.test.ts`
 * and `src/sync/theme-parity.test.ts`; this spec covers what those cannot see: accessible names
 * on rendered icon buttons and live keyboard behaviour.
 */

// Never let a reused real-flavored server drive real banks (see block-real-sync.ts).
test.beforeEach(async ({ page }) => blockRealSync(page));

const NOW = Date.now();
const recent = (msAgo: number): string => new Date(NOW - msAgo).toISOString();
const HOUR = 60 * 60 * 1000;

const ACCT_FRESH = 'e2ed000b-0000-4000-8000-000000000001'; // imported → dashboard shows the per-account Sync icon
const ACCT_WORK = 'e2ed000b-0000-4000-8000-000000000002'; // pending → /review + /session/[id]
const WORK_SESSION = 'e2e-a11y-work';

const accountsConfig = {
  budgetName: 'E2E A11y Budget',
  mappings: [
    {
      ynabAccountId: ACCT_FRESH,
      ynabAccountName: 'Poalim - Fresh',
      provider: 'hapoalim',
      owner: 'Shared',
      kind: 'bank',
    },
    {
      ynabAccountId: ACCT_WORK,
      ynabAccountName: 'Visa - 7103',
      provider: 'visaCal',
      owner: 'Alex',
      kind: 'card',
    },
  ],
};

const freshSession = {
  id: 'e2e-a11y-fresh',
  createdAt: recent(HOUR),
  provider: 'hapoalim',
  ynabAccountId: ACCT_FRESH,
  ynabAccountName: 'Poalim - Fresh',
  fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
  stats: { totalFetched: 3, matched: 3, pendingMatches: 0, new: 0, skipped: 0 },
  newTransactions: [],
  pendingUpdates: [],
  skippedTransactions: [],
  categories: [],
  payeeCategoryMap: [],
  existingPayees: [],
  status: 'imported',
};

// One PENDING (un-approved) but categorized row → approvable via keyboard (Space).
const workSession = {
  id: WORK_SESSION,
  createdAt: recent(HOUR),
  provider: 'visaCal',
  ynabAccountId: ACCT_WORK,
  ynabAccountName: 'Visa - 7103',
  fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
  stats: { totalFetched: 1, matched: 0, pendingMatches: 0, new: 1, skipped: 0 },
  newTransactions: [
    {
      rowId: 'n1',
      provider: { date: '2026-05-20', amount: -50, description: 'SHELL', type: 'normal' },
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
      reviewStatus: 'pending',
    },
  ],
  pendingUpdates: [],
  skippedTransactions: [],
  categories: [
    {
      groupName: 'Everyday',
      groupId: 'gB',
      categories: [{ id: 'cb1', name: 'Fuel', fullName: 'Everyday: Fuel' }],
    },
  ],
  payeeCategoryMap: [],
  existingPayees: ['Shell'],
  status: 'pending_review',
};

const SESSIONS = [freshSession, workSession];

test.beforeEach(async () => {
  await mkdir(SESSIONS_DIR, { recursive: true });
  await seedAccounts(accountsConfig);
  for (const s of SESSIONS) await writeFile(sessionFile(s.id), JSON.stringify(s, null, 2), 'utf8');
});

test.afterEach(async () => {
  for (const s of SESSIONS) await rm(sessionFile(s.id), { force: true });
  await clearAccounts();
});

test('dashboard: the per-account Sync icon button has an explicit aria-label', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Sync all accounts/ })).toBeVisible();
  // The icon-only per-account sync control (fresh account) must carry aria-label, not only title.
  await expect(page.locator('button[aria-label="Sync this account"]')).toHaveCount(1);
});

test('multi-account review: the sort-direction toggle has an explicit aria-label', async ({
  page,
}) => {
  await page.goto(`/review?accounts=${ACCT_WORK}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('button[aria-label^="Sort "]')).toHaveCount(1);
});

test('single-session review: sort toggle + back control both have accessible names', async ({
  page,
}) => {
  await page.goto(`/session/${WORK_SESSION}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('button[aria-label^="Sort "]')).toHaveCount(1);
  // The back control (icon-only Link>Button) must expose an accessible name.
  await expect(page.getByRole('button', { name: 'Back to dashboard' })).toBeVisible();
});

test('keyboard nav: j focuses a row and Space toggles its approval', async ({ page }) => {
  await page.goto(`/review?accounts=${ACCT_WORK}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 });

  // The single seeded row starts un-approved → no "Unapprove" affordance yet.
  await expect(page.getByRole('button', { name: 'Unapprove' })).toHaveCount(0);

  await page.locator('body').click(); // ensure focus is on the page, not an input
  await page.keyboard.press('j'); // focus the first row
  await page.keyboard.press('Space'); // toggle approve on the focused row

  // The row is now approved via the keyboard → an Unapprove affordance appears.
  await expect(page.getByRole('button', { name: 'Unapprove' })).toHaveCount(1);

  // The affordance is optimistic: wait for the write itself, so it never lands after this
  // file's cleanup and leaves a stray session for a later spec.
  await expect
    .poll(
      async () =>
        JSON.parse(await readFile(sessionFile(WORK_SESSION), 'utf8')).newTransactions[0]
          .reviewStatus
    )
    .toBe('approved');
});
