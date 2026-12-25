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
 * Import → a calm dashboard, where the balances the sync saved are compared with no check job
 * (DECISIONS #178): one card is off by its extra cleared row, and the two bill cards read their
 * bills → Sync all again, which finds nothing new → Mark uncleared, and the off card matches →
 * Check again, the one check job → Reconcile (the real routes, the real YNAB client and the
 * stand-in's bulk PATCH; DECISIONS #157), then the two cards reconciled by their bill: Amex 7107
 * directly, Visa Cal 7106 after Mark cleared on its payment (DECISIONS #163). The banner is
 * checked on every page.
 */

const BANNER = 'Demo data — nothing here is real, nothing is sent anywhere';

async function expectBanner(page: Page): Promise<void> {
  await expect(page.getByTestId('demo-banner')).toHaveText(BANNER);
}

/** The demo card whose YNAB has one cleared row the bank does not show (`max7103`). */
const OFF_CARD = 'Max - 7103 (Alex)';

/** The demo's two bill cards: Amex reconciles its charged bill, Cal waits for its payment. */
const AMEX_CARD = 'Amex - 7107 (Sam)';
const CAL_CARD = 'Visa Cal - 7106 (Alex)';
const BILL_DAY = '\\d{1,2} [A-Z][a-z]{2,3}';

/**
 * Press the dashboard's "Check again" and wait for the check job to finish. The button reads so
 * once every account has a current balance, which the sync left behind (DECISIONS #168, #178).
 */
async function checkAgain(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Check again', exact: true }).click();
  await expect(page).toHaveURL(/\/sync\?kind=check$/);
  await expect(page.getByText('Check complete').first()).toBeVisible({ timeout: 120_000 });
  await page.getByRole('button', { name: 'Back to dashboard' }).click();
  await expect(page).toHaveURL(/\/$/);
}

/** Escapes every RegExp metacharacter, backslash included, so `text` matches literally. */
const escapeRegExp = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

/** The account's chip on the dashboard: a link named "<account>: <chip text>". */
const chipOf = (page: Page, text: RegExp) =>
  page.getByRole('link', {
    name: new RegExp(`^${escapeRegExp(OFF_CARD)}: ${text.source}`),
  });

/** A card's chip on the dashboard, by the card's name. */
const chipOfCard = (page: Page, card: string, text: string) =>
  page.getByRole('link', { name: new RegExp(`^${escapeRegExp(card)}: ${text}$`) });

/** What the three cards read from the sync's own balances, once its rows are in YNAB. */
async function expectSyncedBalances(page: Page): Promise<void> {
  await expect(chipOf(page, /Off by/)).toBeVisible();
  await expect(chipOfCard(page, AMEX_CARD, `Matches the ${BILL_DAY} bill`)).toBeVisible();
  await expect(
    chipOfCard(page, CAL_CARD, `Matches the ${BILL_DAY} bill once its payment is cleared`)
  ).toBeVisible();
}

/** When each account's balance was read, by account id, as the page is told. */
async function checkTimes(page: Page): Promise<Map<string, string>> {
  const body = (await page.request.get('/api/reconcile').then((r) => r.json())) as {
    accounts: Array<{ ynabAccountId: string; check: { checkedAt: string } | null }>;
  };
  return new Map(body.accounts.map((a) => [a.ynabAccountId, a.check?.checkedAt ?? '']));
}

const row = (page: Page, text: string) => page.locator('tr[data-row-id]').filter({ hasText: text });

test('the demo: sync all, review, import, re-sync, then check, un-clear and reconcile', async ({
  page,
}) => {
  test.setTimeout(240_000);
  // Every check job the walk starts: none until "Check again".
  let checkJobs = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/reconcile/check') checkJobs++;
  });

  // ── Dashboard ──
  await page.goto('/');
  await expectBanner(page);
  // The demo never talks to YNAB's API, so it never shows YNAB's notice (DECISIONS #158).
  await expect(page.getByTestId('ynab-acknowledgement-gate')).toHaveCount(0);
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
  await page.getByRole('dialog').getByRole('option', { name: '🎲 Kids & Toys' }).click();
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
  expect(calm.accounts.map((a) => [a.state, a.pending])).toEqual(Array(8).fill(['fresh', 0]));
  // The sync saved each balance or bill, so the chips compare them with no check.
  await expectSyncedBalances(page);

  const firstRead = await checkTimes(page);
  expect(firstRead.size).toBe(8);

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
  const latest = [...sessions].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 8);
  expect(latest.map((s) => s.stats.new + s.stats.pendingMatches)).toEqual(Array(8).fill(0));
  expect(latest.reduce((n, s) => n + (s.stats.ignored ?? 0), 0)).toBe(1);
  await nothing.click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { level: 1 })).toContainText("Everything's in sync");

  // ── Every page carries the banner ──
  await page.goto('/sessions');
  await expectBanner(page);

  // ── The second sync's balances: one card is off by its extra cleared row, still with no check ──
  // The chips read the same as before it, so the times prove whose balances they are. The last one
  // can be written just after its account reads as done.
  await expect
    .poll(async () => {
      const now = await checkTimes(page);
      return [...firstRead].filter(([id, at]) => at !== '' && (now.get(id) ?? '') > at).length;
    })
    .toBe(8);
  await page.goto('/');
  await expectSyncedBalances(page);
  await chipOf(page, /Off by/).click();
  await expect(page).toHaveURL(/\/reconcile\//);
  await expectBanner(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(OFF_CARD);
  await expect(page.getByText(/Off by/).first()).toBeVisible();
  await expect(page.getByText(/^Read by the sync on /)).toBeVisible();
  // Off by a row, so there is nothing to reconcile yet.
  await expect(page.getByRole('button', { name: 'Reconcile', exact: true })).toHaveCount(0);

  // ── Mark the listed row uncleared: the account matches, with no check ──
  const markUncleared = page.getByRole('button', { name: 'Mark uncleared' });
  await expect(markUncleared).toHaveCount(1);
  await markUncleared.click();
  // The refetched view matches the balance's lists again against YNAB (DECISIONS #161), so the
  // row drops off the list instead of staying listed as "Marked uncleared", and the balance equals
  // YNAB's.
  await expect(markUncleared).toHaveCount(0);
  await expect(page.getByText('Matches', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reconcile', exact: true })).toBeVisible();
  expect(checkJobs).toBe(0);

  // ── Check again: the one check job, whose own result takes the sync's place ──
  await page.goto('/');
  await checkAgain(page);
  expect(checkJobs).toBe(1);
  await expect(chipOf(page, /Matches/)).toBeVisible();

  // ── Reconcile: the person's click, then the dialog's ──
  await chipOf(page, /Matches/).click();
  await expect(page).toHaveURL(/\/reconcile\//);
  await expect(page.getByText(/^Checked .* · rows from /)).toBeVisible();
  await page.getByRole('button', { name: 'Reconcile', exact: true }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm.getByRole('heading', { name: `Reconcile ${OFF_CARD}?` })).toBeVisible();
  await confirm.getByRole('button', { name: 'Reconcile', exact: true }).click();
  await expect(page.getByText(/^Reconciled \d+ rows?\.$/)).toBeVisible();
  await expect(page.getByText(/^Reconciled \d{1,2} [A-Z][a-z]{2,3}$/)).toBeVisible();

  // ── The dashboard chip reads Reconciled <d MMM> ──
  await page.goto('/');
  await expect(chipOf(page, /Reconciled \d{1,2} [A-Z][a-z]{2,3}$/)).toBeVisible();

  // ── A card by its bill: Amex 7107 reconciles its charged bill's rows directly ──
  await chipOfCard(page, AMEX_CARD, `Matches the ${BILL_DAY} bill`).click();
  await expect(page).toHaveURL(/\/reconcile\//);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(AMEX_CARD);
  await page.getByRole('button', { name: 'Reconcile', exact: true }).click();
  const amexConfirm = page.getByRole('alertdialog');
  await expect(
    amexConfirm.getByText(
      new RegExp(`^Reconcile \\d+ rows? up to the ${BILL_DAY} bill\\? They lock in YNAB\\.$`)
    )
  ).toBeVisible();
  await amexConfirm.getByRole('button', { name: 'Reconcile', exact: true }).click();
  // The refetched view's chip, not the brief "Reconciled N rows." line.
  await expect(page.getByText(new RegExp(`^Reconciled to the ${BILL_DAY} bill$`))).toBeVisible();

  // ── Visa Cal 7106: Mark its payment cleared first, then Reconcile ──
  await page.goto('/');
  await chipOfCard(
    page,
    CAL_CARD,
    `Matches the ${BILL_DAY} bill once its payment is cleared`
  ).click();
  await expect(page).toHaveURL(/\/reconcile\//);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(CAL_CARD);
  const payments = page
    .getByRole('heading', { name: 'Card payments to clear' })
    .locator('xpath=ancestor::section');
  await payments.getByRole('button', { name: 'Mark cleared' }).click();
  // The card is compared again: the payment is listed no more, and the bill matches as it is.
  await expect(page.getByRole('heading', { name: 'Card payments to clear' })).toHaveCount(0);
  await expect(page.getByText(new RegExp(`^Matches the ${BILL_DAY} bill$`))).toBeVisible();
  await page.getByRole('button', { name: 'Reconcile', exact: true }).click();
  const calConfirm = page.getByRole('alertdialog');
  await expect(
    calConfirm.getByText(
      new RegExp(`^Reconcile \\d+ rows? up to the ${BILL_DAY} bill\\? They lock in YNAB\\.$`)
    )
  ).toBeVisible();
  await calConfirm.getByRole('button', { name: 'Reconcile', exact: true }).click();
  await expect(page.getByText(new RegExp(`^Reconciled to the ${BILL_DAY} bill$`))).toBeVisible();

  // ── The dashboard chips read Reconciled to the <d MMM> bill ──
  await page.goto('/');
  await expect(chipOfCard(page, AMEX_CARD, `Reconciled to the ${BILL_DAY} bill`)).toBeVisible();
  await expect(chipOfCard(page, CAL_CARD, `Reconciled to the ${BILL_DAY} bill`)).toBeVisible();
});
