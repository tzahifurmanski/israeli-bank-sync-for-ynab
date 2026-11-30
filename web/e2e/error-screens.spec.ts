import { test, expect } from '@playwright/test';
import { blockRealSync } from './block-real-sync';

/**
 * The app's own screens replace Next's defaults, under the real App Router. The unit
 * tests (`src/app/*.test.tsx`) render each file; only a browser shows that Next picks the files
 * up, renders them inside the root layout and answers an unknown address with a 404.
 *
 * Nothing on disk: the broken session is a stubbed `GET /api/sessions/:id`.
 */

test.beforeEach(async ({ page }) => blockRealSync(page));

test("an address with no page shows the app's not-found screen, with a 404 and a way home", async ({
  page,
}) => {
  const response = await page.goto('/no-such-page');

  expect(response?.status()).toBe(404);
  await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText('There is no page at this address.')).toBeVisible();

  await page.getByRole('link', { name: 'Back to dashboard' }).click();
  await expect(page).toHaveURL(/\/$/);
});

test("a page that fails to render shows the app's error screen, never the error", async ({
  page,
}) => {
  // A session the page cannot render: its row lists are not lists. The page throws while
  // rendering, as a bug in a page would.
  await page.route(/\/api\/sessions\/e2e-broken-session$/, (route) =>
    route.fulfill({
      json: {
        id: 'e2e-broken-session',
        createdAt: new Date().toISOString(),
        provider: 'visaCal',
        ynabAccountId: 'e2e-broken-account',
        ynabAccountName: 'Visa - 7103',
        fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
        stats: { totalFetched: 0, matched: 0, pendingMatches: 0, new: 0, skipped: 0 },
        newTransactions: null,
        pendingUpdates: null,
        skippedTransactions: [],
        categories: [],
        payeeCategoryMap: [],
        existingPayees: [],
        status: 'pending_review',
      },
    })
  );

  await page.goto('/session/e2e-broken-session');

  const screen = page.getByRole('alert').filter({ hasText: 'Something went wrong' });
  await expect(screen.getByRole('heading', { level: 1, name: 'Something went wrong' })).toBeVisible(
    { timeout: 30_000 }
  );
  await expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(screen.getByRole('link', { name: 'Back to dashboard' })).toHaveAttribute(
    'href',
    '/'
  );

  // The page's own text, not Next's development overlay (a shadow root innerText leaves out):
  // the error's wording appears nowhere on it.
  const text = await page.evaluate(() => document.body.innerText);
  expect(text).not.toMatch(/TypeError|iterable|newTransactions/i);

  await screen.getByRole('link', { name: 'Back to dashboard' }).click();
  await expect(page).toHaveURL(/\/$/);
});
