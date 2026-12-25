import { test, expect } from '@playwright/test';
import { blockRealSync } from './block-real-sync';

/**
 * The empty `/sessions` state (`no-sessions.tsx`) had zero coverage of
 * any kind before this spec. `GET /api/sessions` is stubbed to `[]` — the
 * real on-disk `data/sessions` dir is never touched (this repo's e2e rule:
 * stubs only, no disk seeding for sessions).
 */

// Never let a reused real-flavored server drive real banks (see block-real-sync.ts) —
// this spec starts from the dashboard before following its "Sync sessions" link.
test.beforeEach(async ({ page }) => blockRealSync(page));

test('the "Sync sessions" dashboard link lands on an empty review queue and shows the no-sessions empty state', async ({
  page,
}) => {
  await page.route('**/api/sessions', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) })
  );

  await page.goto('/');

  // The dashboard's own CTA into the sessions list.
  await page.getByRole('link', { name: 'Sync sessions' }).click();
  await expect(page).toHaveURL(/\/sessions$/);

  // Exact copy from web/src/components/empty-states/no-sessions.tsx.
  await expect(page.getByRole('heading', { name: 'No sync sessions yet' })).toBeVisible();
  await expect(
    page.getByText('Run a bank sync from the dashboard to create a review session')
  ).toBeVisible();
  await expect(page.getByRole('link', { name: 'dashboard', exact: true })).toHaveAttribute(
    'href',
    '/'
  );

  // Neither the loading spinner nor any session card renders alongside it.
  await expect(page.locator('.animate-spin')).toHaveCount(0);
  await expect(page.getByText(/^History \(/)).toHaveCount(0);
});
