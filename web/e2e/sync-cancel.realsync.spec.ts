import { test, expect, type Page } from '@playwright/test';
import { seedRealSyncAccounts, installOneZeroSafetyNet, launchSyncAll } from './realsync-fixtures';

/**
 * Only the "Cancel sync" button → "Stop sync" confirm cancels a job (the last two
 * tests). Leaving `/sync` never does (DECISIONS #1089): in-app, where the screen's
 * cleanup runs (`page.goBack()`, the first test), and by a full-document navigation,
 * where it does not (`page.goto('/')`, the second). Both find the job again through
 * `GET /api/sync/current`.
 *
 * Needs the real-events runner (see hapoalim-banner.realsync.spec.ts /
 * token-refresh.realsync.spec.ts for the same reasoning) — the simulated
 * runner never calls the sync API at all.
 *
 * Route layering matches the other realsync specs in this suite:
 * installOneZeroSafetyNet first, blockRealSync (armed inside
 * seedRealSyncAccounts's beforeEach) next, explicit stubs registered last so
 * they win.
 */

const ID = {
  visaCal: 'e2ed0009-aaaa-aaaa-aaaa-aaaaaaaaaaa1',
};

const accountsConfig = {
  budgetName: 'E2E Sync Cancel Budget',
  mappings: [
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

/**
 * Stubs the sync wire: the start POST returns `jobId` (held pending with `holdStart`
 * until `releaseStart()`), the job stays `running` forever, and every cancel POST's
 * `job` param is recorded. Also installs the OneZero safety net (must stay at 0 hits).
 */
async function stubCancellableJob(page: Page, jobId: string, opts: { holdStart?: boolean } = {}) {
  const counts = { safetyNet: 0, syncPost: 0, statusGet: 0 };
  const cancelJobs: (string | null)[] = [];
  let statusGetAfterCancel = 0;
  let releaseStart: () => void = () => {};
  const started = new Promise<void>((resolve) => (releaseStart = resolve));
  if (!opts.holdStart) releaseStart();

  await installOneZeroSafetyNet(page, counts);

  await page.route('**/api/sync', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    counts.syncPost++;
    await started;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ jobId }),
    });
  });

  const state = {
    jobId,
    status: 'running',
    accounts: [
      {
        accountId: ID.visaCal,
        name: 'Visa - Card',
        provider: 'visaCal',
        phase: 'fetch',
        fetched: 2,
      },
    ],
  };

  await page.route('**/api/sync/current', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        job: counts.syncPost > 0 && cancelJobs.length === 0 ? state : null,
      }),
    })
  );

  await page.route('**/api/sync/status**', async (route) => {
    counts.statusGet++;
    if (cancelJobs.length > 0) statusGetAfterCancel++;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(state),
    });
  });

  await page.route('**/api/sync/cancel**', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    cancelJobs.push(new URL(route.request().url()).searchParams.get('job'));
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ cancelled: true }),
    });
  });

  return { counts, cancelJobs, statusGetAfterCancel: () => statusGetAfterCancel, releaseStart };
}

async function confirmCancel(page: Page) {
  await page.getByRole('button', { name: /cancel sync/i }).click();
  await expect(page.getByText('Stop this sync?')).toBeVisible();
  await page.getByRole('button', { name: 'Stop sync' }).click();
}

for (const [how, leave] of [
  ['in-app (the screen cleans up)', (page: Page) => page.goBack()],
  ['by a full-document navigation', (page: Page) => page.goto('/')],
] as const) {
  test(`leaving /sync ${how} keeps the job running, and the header leads back`, async ({
    page,
  }) => {
    const wire = await stubCancellableJob(page, 'e2e-cncl-job-1');

    await launchSyncAll(page);
    await expect.poll(() => wire.counts.statusGet).toBeGreaterThanOrEqual(1);

    await leave(page);
    await expect(page).toHaveURL('/');
    await expect(page.getByText('A sync is running')).toBeVisible();

    await page.getByRole('link', { name: 'View progress' }).click();
    await expect(page).toHaveURL('/sync');
    await expect(page.getByRole('button', { name: /cancel sync/i })).toBeVisible();
    await expect(page.getByText('Visa - Card', { exact: true })).toBeVisible();

    expect(wire.counts.syncPost).toBe(1); // re-attached, never started again
    expect(wire.cancelJobs).toEqual([]);
    expect(wire.counts.safetyNet).toBe(0);
  });
}

test('the Cancel sync button, once confirmed, cancels the job exactly once and returns to the dashboard', async ({
  page,
}) => {
  const jobId = 'e2e-cncl-job-3';
  const wire = await stubCancellableJob(page, jobId);

  await launchSyncAll(page);
  await expect.poll(() => wire.counts.statusGet).toBeGreaterThanOrEqual(1);

  // "Keep syncing" first: closes the dialog, sends nothing, stays on /sync.
  await page.getByRole('button', { name: /cancel sync/i }).click();
  await page.getByRole('button', { name: 'Keep syncing' }).click();
  await expect(page.getByText('Stop this sync?')).toBeHidden();
  expect(wire.cancelJobs.length).toBe(0);
  await expect(page).toHaveURL('/sync');

  await confirmCancel(page);

  await expect(page).toHaveURL('/');
  await expect(page.getByText('Sync cancelled')).toBeVisible();
  await expect.poll(() => wire.cancelJobs.length).toBe(1);
  expect(wire.cancelJobs).toEqual([jobId]);

  await page
    .waitForRequest((req) => req.url().includes('/api/sync/'), { timeout: 1500 })
    .catch(() => null);
  expect(wire.cancelJobs.length).toBe(1); // the unmount cleanup did not send a second one
  expect(wire.statusGetAfterCancel()).toBe(0);
  expect(wire.counts.safetyNet).toBe(0);
});

test('Cancel sync clicked before the start request returned still cancels that job once it does', async ({
  page,
}) => {
  const jobId = 'e2e-cncl-job-4';
  const wire = await stubCancellableJob(page, jobId, { holdStart: true });

  await launchSyncAll(page);
  await expect.poll(() => wire.counts.syncPost).toBe(1);
  expect(wire.counts.statusGet).toBe(0); // no job id yet

  await confirmCancel(page);
  await expect(page).toHaveURL('/');
  expect(wire.cancelJobs.length).toBe(0); // nothing to cancel until the id arrives

  wire.releaseStart();
  await expect.poll(() => wire.cancelJobs.length).toBe(1);
  expect(wire.cancelJobs).toEqual([jobId]);
  expect(wire.counts.statusGet).toBe(0); // a cancelled runner never starts polling
  expect(wire.counts.safetyNet).toBe(0);
});
