import { test, expect } from '@playwright/test';
import { seedRealSyncAccounts, installOneZeroSafetyNet, launchSyncAll } from './realsync-fixtures';

/**
 * B5: the OneZero token-refresh CTA + dialog, exercised against the
 * REAL-SYNC-flavored dev server (see web/playwright.config.ts's
 * chromium-realsync project / :3142 webServer entry).
 *
 * Why a second server: under `next dev` on :3141, /sync always gets the
 * SIMULATED runner (NEXT_PUBLIC_REAL_SYNC defaults to '0' there — see
 * web/next.config.ts), which never produces `phase: 'error'` /
 * `errorType: 'tokenExpired'` — so the "Refresh token" CTA
 * (web/src/components/dashboard/sync-progress.tsx) is unreachable in the rest
 * of this suite. The :3142 server bakes NEXT_PUBLIC_REAL_SYNC=1 at build time,
 * so the real runner (web/src/lib/sync-runner.ts's createRealSyncRunner) is
 * live — but every network edge it and the dialog touch is stubbed below, so
 * nothing here ever hits a real bank, YNAB, or places a real phone call.
 *
 * Route layering (registration order matters — Playwright matches
 * newest-registered-first):
 *   1. installOneZeroSafetyNet (web/e2e/realsync-fixtures.ts) — the REAL
 *      request route places a REAL phone call, so it must never execute.
 *   2. blockRealSync (armed inside seedRealSyncAccounts's beforeEach) — 503s
 *      any /api/sync* call the explicit stubs below don't override.
 *   3. The explicit stubs for POST /api/sync, GET /api/sync/status, and the
 *      two OneZero OTP routes — registered LAST, so they win over both nets
 *      above for the exact calls this flow is expected to make.
 * If the safety net counter is ever > 0, a code path reached an endpoint the
 * explicit stubs don't cover — that's a bug in the stubs, not something to
 * paper over by loosening the safety net.
 */

const ID = {
  oneZero: 'e2ed0007-aaaa-aaaa-aaaa-aaaaaaaaaaa1',
  visaCal: 'e2ed0007-bbbb-bbbb-bbbb-bbbbbbbbbbb2',
};

const accountsConfig = {
  budgetName: 'E2E Token Refresh Budget',
  mappings: [
    {
      ynabAccountId: ID.oneZero,
      ynabAccountName: 'OneZero - Checking',
      provider: 'oneZero',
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

test('a tokenExpired account surfaces the Refresh token CTA and the OTP dialog completes against stubbed routes', async ({
  page,
}) => {
  const counts = { safetyNet: 0, syncPost: 0, statusGet: 0, otpRequest: 0, otpVerify: 0 };

  // 1) Hard safety net — must never fire once the explicit stubs below are in place.
  await installOneZeroSafetyNet(page, counts);

  // 2) blockRealSync already armed in seedRealSyncAccounts's beforeEach (fires
  //    before this test body runs), 503-ing any /api/sync* call the explicit
  //    stubs below don't override.

  // 3) Explicit stubs — registered last, so they win for the exact calls this
  //    flow makes.
  const jobId = 'e2e-job-1';
  // "Sync again" after the refresh starts a SECOND job, for the OneZero account alone.
  const rerunJobId = 'e2e-job-2';

  await page.route('**/api/sync', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    counts.syncPost++;
    const body = route.request().postDataJSON() as { accountIds?: string[]; months?: number };
    expect(body.months).toBe(1);
    if (counts.syncPost === 1) {
      expect(new Set(body.accountIds)).toEqual(new Set([ID.oneZero, ID.visaCal]));
    } else {
      expect(body.accountIds).toEqual([ID.oneZero]);
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ jobId: counts.syncPost === 1 ? jobId : rerunJobId }),
    });
  });

  await page.route('**/api/sync/status**', async (route) => {
    counts.statusGet++;
    if (route.request().url().includes(rerunJobId)) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          jobId: rerunJobId,
          status: 'done',
          accounts: [
            {
              accountId: ID.oneZero,
              name: 'OneZero - Checking',
              provider: 'oneZero',
              phase: 'done',
              fetched: 5,
              matched: 3,
              neu: 2,
              pending: 0,
            },
          ],
        }),
      });
    }
    const state = {
      jobId,
      status: 'done',
      accounts: [
        {
          accountId: ID.oneZero,
          name: 'OneZero - Checking',
          provider: 'oneZero',
          phase: 'error',
          fetched: 0,
          error: { type: 'tokenExpired', message: 'OneZero long-term token expired' },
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

  await page.route('**/api/onezero/otp/request', async (route) => {
    counts.otpRequest++;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ flowId: 'e2e-flow-1' }),
    });
  });

  await page.route('**/api/onezero/otp/verify', async (route) => {
    counts.otpVerify++;
    const body = route.request().postDataJSON() as { flowId?: string; otpCode?: string };
    expect(body.flowId).toBe('e2e-flow-1');
    expect(body.otpCode).toBe('1234');
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, persisted: true, reusable: true }),
    });
  });

  // Dashboard → Sync all accounts → /sync (real runner, stubbed wire).
  await launchSyncAll(page);

  // The real runner POSTed /api/sync and polled the (terminal) status once.
  await expect.poll(() => counts.syncPost).toBe(1);
  await expect.poll(() => counts.statusGet).toBeGreaterThanOrEqual(1);

  // The oneZero row surfaces its error + the Refresh token CTA (exact copy
  // from sync-progress.tsx); the visaCal row finished cleanly.
  await expect(page.getByText('OneZero needs a new code')).toBeVisible();
  const refreshButton = page.getByRole('button', { name: 'Refresh token' });
  await expect(refreshButton).toBeVisible();
  await expect(page.getByText('All matched')).toBeVisible();

  // Open the dialog — its open-triggered request fires immediately.
  await refreshButton.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Refresh OneZero token' })).toBeVisible();
  await expect.poll(() => counts.otpRequest).toBe(1);

  // Code input appears (request stub returned a flowId → phase: enterCode).
  const codeInput = dialog.getByLabel('Verification code');
  await expect(codeInput).toBeVisible();
  await codeInput.fill('1234');
  await dialog.getByRole('button', { name: 'Verify code' }).click();

  // Success copy (exact, from token-refresh-dialog.tsx) — the job is finished, so the
  // dialog offers the re-run itself.
  await expect(
    dialog.getByText('Token saved — sync OneZero again to fetch its transactions.')
  ).toBeVisible();
  await expect.poll(() => counts.otpVerify).toBe(1);

  // Sync again → a second job for the OneZero account ONLY; the Visa row keeps its result.
  await dialog.getByRole('button', { name: 'Sync again' }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => counts.syncPost).toBe(2);
  await expect(page.getByText('OneZero needs a new code')).toBeHidden();
  await expect(page.getByText('2 new')).toBeVisible();
  await expect(page.getByText('All matched')).toBeVisible();

  // Nothing reached the hard safety net — the explicit stubs covered everything.
  expect(counts.safetyNet).toBe(0);
  expect(counts.otpRequest).toBe(1);
  expect(counts.otpVerify).toBe(1);
});
