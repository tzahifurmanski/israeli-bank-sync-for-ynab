import { test, expect } from '@playwright/test';
import { seedRealSyncAccounts, installOneZeroSafetyNet, launchSyncAll } from './realsync-fixtures';

/**
 * The "A Chromium window will open for Bank Hapoalim" heads-up banner
 * (web/src/components/dashboard/sync-progress.tsx's `interactiveBrowserActive`
 * block) only ever renders while a hapoalim account is in `connect`/`fetch`
 * phase — under the SIMULATED runner (:3141, the rest of this suite) there are
 * no real per-account phases to drive it into that state on demand, so this
 * needs the real-events runner (see token-refresh.realsync.spec.ts for the
 * same reasoning and the route-layering precedent this file follows).
 *
 * Route layering (registration order matters — Playwright matches
 * newest-registered-first):
 *   1. installOneZeroSafetyNet (web/e2e/realsync-fixtures.ts) — nothing in
 *      this journey should ever reach OneZero's OTP endpoints; a hit here
 *      means a code path escaped the explicit stubs below.
 *   2. blockRealSync (armed inside seedRealSyncAccounts's beforeEach) — 503s
 *      any /api/sync* call the explicit stubs don't override.
 *   3. The explicit stubs for POST /api/sync and GET /api/sync/status,
 *      registered last so they win for the exact calls this flow makes.
 */

const ID = {
  hapoalim: 'e2ed0003-aaaa-aaaa-aaaa-aaaaaaaaaaa1',
  visaCal: 'e2ed0003-bbbb-bbbb-bbbb-bbbbbbbbbbb2',
};

const accountsConfig = {
  budgetName: 'E2E Hapoalim Banner Budget',
  mappings: [
    {
      ynabAccountId: ID.hapoalim,
      ynabAccountName: 'Hapoalim - Checking',
      provider: 'hapoalim',
      owner: 'Shared',
      kind: 'bank',
    },
    {
      ynabAccountId: ID.visaCal,
      ynabAccountName: 'Visa - Card',
      provider: 'visaCal',
      owner: 'Alex',
      kind: 'card',
    },
  ],
};

seedRealSyncAccounts(accountsConfig);

test('a Hapoalim account connecting shows the Chromium heads-up banner, and it clears once the job is done', async ({
  page,
}) => {
  const counts = { safetyNet: 0, syncPost: 0, statusGet: 0 };

  // 1) Hard safety net — must never fire; nothing here touches OneZero.
  await installOneZeroSafetyNet(page, counts);

  // 2) blockRealSync already armed in seedRealSyncAccounts's beforeEach.

  // 3) Explicit stubs, registered last.
  const jobId = 'e2e-hban-job-1';
  // Flipped by the test body once the banner has been observed — read fresh
  // on every GET /api/sync/status so the SAME running job can transition from
  // "Hapoalim connecting" to "done" without a second POST /api/sync.
  let hapoalimDone = false;

  await page.route('**/api/sync', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    counts.syncPost++;
    const body = route.request().postDataJSON() as { accountIds?: string[] };
    expect(new Set(body.accountIds)).toEqual(new Set([ID.hapoalim, ID.visaCal]));
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ jobId }),
    });
  });

  await page.route('**/api/sync/status**', async (route) => {
    counts.statusGet++;
    const state = {
      jobId,
      status: hapoalimDone ? 'done' : 'running',
      accounts: [
        {
          accountId: ID.hapoalim,
          name: 'Hapoalim - Checking',
          provider: 'hapoalim',
          phase: hapoalimDone ? 'done' : 'connect',
          fetched: hapoalimDone ? 12 : 0,
          ...(hapoalimDone ? { matched: 10, neu: 2, pending: 0 } : {}),
        },
        {
          accountId: ID.visaCal,
          name: 'Visa - Card',
          provider: 'visaCal',
          phase: 'done',
          fetched: 4,
          matched: 4,
          neu: 0,
          pending: 0,
        },
      ],
    };
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(state),
    });
  });

  // Dashboard → Sync all accounts → /sync (real runner, stubbed wire).
  await launchSyncAll(page);

  await expect.poll(() => counts.syncPost).toBe(1);
  // The real runner's first poll landed too — the job is genuinely in flight,
  // not just "POST accepted".
  await expect.poll(() => counts.statusGet).toBeGreaterThanOrEqual(1);

  // Exact copy from sync-progress.tsx's interactiveBrowserActive banner —
  // the span's own text is exactly this string (the rest of the paragraph is
  // a sibling text node), so an exact match locates it unambiguously.
  const banner = page.getByText('A Chromium window will open for Bank Hapoalim', { exact: true });
  await expect(banner).toBeVisible();

  // The other (non-interactive) account already finished cleanly underneath.
  await expect(page.getByText('All matched')).toBeVisible();

  // Flip the polled job to terminal — the banner drops the moment no account
  // is left in connect/fetch.
  hapoalimDone = true;
  await expect(banner).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Review \d+ transactions/ })).toBeVisible();

  // Nothing reached the hard safety net.
  expect(counts.safetyNet).toBe(0);
});
