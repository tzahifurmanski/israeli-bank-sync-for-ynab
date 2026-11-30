import { test, expect, type Page } from '@playwright/test';

/**
 * `npm run demo` end to end (DECISIONS #129), in the `chromium-demo` project against the server
 * the demo launcher starts (web/playwright.config.ts): the production build, the REAL `/sync`
 * screen and worker, the real review screens and the REAL import route, on invented data behind
 * the stand-in YNAB.
 *
 * Unlike every other import spec, nothing here is stubbed: globalSetup has already checked this
 * server is a demo server (`assertDemoServer`), whose only YNAB is the loopback stand-in and
 * whose only token is the demo's, so the real import route can reach nothing real. That route
 * running for real is the point of the demo.
 *
 * One walk, in order: Dashboard → Sync all (the shared sign-in, the pause countdown) → Review
 * (ignore one, accept a split, categorise one and let it fill its twin, approve the rest) →
 * Import → a calm dashboard → Sync all again, which finds nothing new. The banner is checked on
 * every page.
 */

const BANNER = 'Demo data — nothing here is real, nothing is sent anywhere';

async function expectBanner(page: Page): Promise<void> {
  await expect(page.getByTestId('demo-banner')).toHaveText(BANNER);
}

const row = (page: Page, text: string) => page.locator('tr[data-row-id]').filter({ hasText: text });

test('the demo: sync all, review, import, then a re-sync finds nothing new', async ({ page }) => {
  test.setTimeout(240_000);

  // ── Dashboard ──
  await page.goto('/');
  await expectBanner(page);
  await expect(page.getByText('Demo household (invented data)')).toBeVisible();
  await expect(page.getByText('Checking (OZ)')).toBeVisible();
  await expect(page.getByText('Max - 7104 (Sam)')).toBeVisible();
  await expect(page.getByText('Amex - 7105 (Sam)')).toBeVisible();
  await page.getByRole('button', { name: 'Sync all accounts' }).click();

  // ── Sync: the real runner, the real worker, the demo bank ──
  await expect(page).toHaveURL(/\/sync$/);
  await expectBanner(page);
  // The second Max login waits out the same-bank pause, counted down on screen.
  await expect(page.getByText(/Waiting \d+ s before the next Max sign-in/)).toBeVisible({
    timeout: 30_000,
  });
  const reviewCta = page.getByRole('button', { name: 'Review 22 transactions' });
  await expect(reviewCta).toBeVisible({ timeout: 60_000 });
  await reviewCta.click();

  // ── Review ──
  await expect(page).toHaveURL(/\/review\?accounts=/);
  await expectBanner(page);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('22 transactions');
  // A pending YNAB transaction the bank row updates: date and amount.
  await expect(row(page, 'Electric Co')).toContainText('was −₪310.00');
  // Hebrew merchant names, their location suffix gone from the payee.
  await expect(row(page, 'סופר השכונה באר שבע')).toBeVisible();

  // Ignore one: an expense from the employer, which Ready to Assign must never take.
  await row(page, 'מעסיק - החזר מקדמה').getByRole('button', { name: 'Ignore' }).click();

  // Accept the suggested split: the home store is usually household goods and groceries.
  const store = row(page, 'מגה בית אילת');
  await store.getByRole('button', { name: 'Set up split' }).click();
  const editor = page.locator('tr[data-split-editor-for="מגה בית"]');
  await expect(editor.getByText('Balanced ✓')).toBeVisible();
  await editor.getByRole('button', { name: 'Save split' }).click();
  await expect(store.getByRole('button', { name: /Split · 2 lines/ })).toBeVisible();
  await store.getByRole('button', { name: 'Approve' }).click();

  // Categorise one toy-shop row; approving it fills the other.
  const toys = row(page, 'צעצועי ירח');
  await toys.first().getByText('Select category...').click();
  await page.getByRole('option', { name: '🎲 Kids & Toys' }).click();
  await toys.first().getByRole('button', { name: 'Approve' }).click();
  await expect(toys.getByText('🎲 Kids & Toys')).toHaveCount(2);

  // Approve everything else that is ready.
  const approve = page.locator('tr[data-row-id] button[aria-label="Approve"]:not([disabled])');
  for (let guard = 0; guard < 30 && (await approve.count()) > 0; guard++) {
    await approve.first().click();
  }
  await expect(approve).toHaveCount(0);

  // ── Import: the real route, to the stand-in YNAB ──
  await page.getByRole('button', { name: /Import 21 to YNAB/ }).click();
  const dialog = page.getByRole('alertdialog');
  await dialog.getByRole('button', { name: /Import 21 Transactions/ }).click();
  await expect(page.getByText('All set!')).toBeVisible({ timeout: 30_000 });

  // ── A calm dashboard ──
  await page.getByRole('button', { name: /Back to dashboard/ }).click();
  await expect(page).toHaveURL(/\/$/);
  await expectBanner(page);
  await expect(page.getByRole('heading', { level: 1 })).toContainText("Everything's in sync");
  const calm = (await page.request.get('/api/dashboard').then((r) => r.json())) as {
    accounts: Array<{ state: string; pending: number }>;
  };
  expect(calm.accounts.map((a) => [a.state, a.pending])).toEqual(Array(6).fill(['fresh', 0]));

  // ── Sync again: every row now matches by import id or the ledger ──
  await page.getByRole('button', { name: 'Sync all accounts' }).click();
  await expect(page).toHaveURL(/\/sync$/);
  await expect(page.getByText('Sync complete')).toBeVisible({ timeout: 60_000 });
  // Nothing to review: the screen's own CTA leads back to the dashboard.
  const nothing = page.getByRole('button', { name: 'Nothing new · back to dashboard' });
  await expect(nothing).toBeVisible();
  const sessions = (await page.request.get('/api/sessions').then((r) => r.json())) as Array<{
    createdAt: string;
    stats: { new: number; pendingMatches: number; ignored?: number };
  }>;
  const latest = [...sessions].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 6);
  expect(latest.map((s) => s.stats.new + s.stats.pendingMatches)).toEqual(Array(6).fill(0));
  expect(latest.reduce((n, s) => n + (s.stats.ignored ?? 0), 0)).toBe(1);
  await nothing.click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { level: 1 })).toContainText("Everything's in sync");

  // ── Every page carries the banner ──
  await page.goto('/sessions');
  await expectBanner(page);
});
