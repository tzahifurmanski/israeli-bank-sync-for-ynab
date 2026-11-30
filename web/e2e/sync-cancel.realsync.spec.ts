import { test, expect, type Page } from '@playwright/test';
import { seedRealSyncAccounts, installOneZeroSafetyNet, launchSyncAll } from './realsync-fixtures';

/**
 * Cancel-on-navigate-away. `createRealSyncRunner` (web/src/lib/sync-runner.ts)
 * returns a `cancel` function from `start()` that the <SyncProgress> screen's
 * `useEffect` cleanup calls on unmount — it stops polling and POSTs
 * `/api/sync/cancel?job=<id>`. Two ways trigger it: navigating away from
 * `/sync` while a job is still running (the first two tests), and the explicit
 * "Cancel sync" button → "Stop sync" confirm (the last two tests).
 *
 * Needs the real-events runner (see hapoalim-banner.realsync.spec.ts /
 * token-refresh.realsync.spec.ts for the same reasoning) — the simulated
 * runner never calls the sync API at all.
 *
 * ⚠️ MEASURED, not assumed: "navigate away" for the PRIMARY test below is
 * `page.goBack()`, not `page.goto('/')`. Tried `page.goto('/')` first (a
 * genuine top-level browser navigation, same as typing a URL into the address
 * bar) and it left `POST /api/sync/cancel` at 0 hits every time — React's
 * `useEffect` cleanup never runs, because a full-document navigation tears
 * down the whole JS realm (React included) before React's own unmount
 * lifecycle gets a chance to fire; nothing in this app wires a
 * `beforeunload`/`pagehide` handler to force it. `page.goBack()` instead pops
 * the history entry Next's App Router itself pushed for `router.push('/sync')`
 * (see `web/src/app/page.tsx`'s `startSync`) — the SAME client-side-navigation
 * machinery a `<Link>` click or `router.push` uses — so React unmounts
 * `<SyncProgress>` properly and its cleanup (the runner's `cancel`) actually
 * fires. This is the real, working mechanism for "leaving `/sync` mid-run" in
 * this SPA; a raw `page.goto` would silently under-test the very thing this
 * spec exists to cover. The SECOND test below pins the `page.goto('/')`
 * behavior deliberately, as documented fact rather than a comment only.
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

  await page.route('**/api/sync/status**', async (route) => {
    counts.statusGet++;
    if (cancelJobs.length > 0) statusGetAfterCancel++;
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

test('navigating away from /sync while a job is still running cancels it exactly once, and polling stops', async ({
  page,
}) => {
  const jobId = 'e2e-cncl-job-1';
  const wire = await stubCancellableJob(page, jobId);

  // Dashboard → Sync all accounts → /sync (real runner, stubbed wire) → at
  // least one status poll lands, proving the job is genuinely in flight.
  await launchSyncAll(page);
  await expect.poll(() => wire.counts.statusGet).toBeGreaterThanOrEqual(1);
  expect(wire.counts.syncPost).toBe(1);

  // Navigate away mid-run — this is the interaction under test. `goBack()`
  // pops Next's own client-side-routed history entry (see the file header
  // comment for why `page.goto('/')` does NOT exercise this), which properly
  // unmounts <SyncProgress> and runs its effect cleanup — the runner's `cancel`.
  await page.goBack();
  await expect(page).toHaveURL('/');

  await expect.poll(() => wire.cancelJobs.length).toBe(1);
  expect(wire.cancelJobs).toEqual([jobId]);

  // No status poll slipped through after the cancel landed — give any
  // straggler a bounded real window to show up (the runner's own poll
  // interval is 1s; a broken cancel would still schedule a next poll then).
  await page
    .waitForRequest((req) => req.url().includes('/api/sync/status'), { timeout: 1500 })
    .catch(() => null);
  expect(wire.statusGetAfterCancel()).toBe(0);

  // Nothing reached the hard safety net.
  expect(wire.counts.safetyNet).toBe(0);
});

test('KNOWN BEHAVIOUR: a hard navigation away from /sync does not cancel the running job', async ({
  page,
}) => {
  const wire = await stubCancellableJob(page, 'e2e-cncl-job-2');

  await launchSyncAll(page);
  await expect.poll(() => wire.counts.statusGet).toBeGreaterThanOrEqual(1);
  expect(wire.counts.syncPost).toBe(1);

  // A HARD navigation this time — a genuine top-level reload, not the in-app
  // goBack() the primary test above uses. Per the file header: this tears
  // down React (and the runner's cleanup) before it gets a chance to run, so
  // cancel is NOT called. This is documented, deliberate behavior — see "The real
  // sync pipeline" in docs/reference/web-gui.md — not a bug this test is chasing.
  await page.goto('/');
  await expect(page).toHaveURL('/');

  // Give the runner's 1s poll interval a bounded window (same technique as
  // the primary test's negative proof above) — long enough to show a cancel
  // WOULD have landed if the cleanup had run. It doesn't.
  await page
    .waitForRequest((req) => req.url().includes('/api/sync/cancel'), { timeout: 1500 })
    .catch(() => null);
  expect(wire.cancelJobs).toEqual([]);

  expect(wire.counts.safetyNet).toBe(0);
});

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
