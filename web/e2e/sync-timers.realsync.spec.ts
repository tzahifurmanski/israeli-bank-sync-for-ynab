import { test, expect, type Locator } from '@playwright/test';
import { seedRealSyncAccounts, installOneZeroSafetyNet, launchSyncAll } from './realsync-fixtures';

/**
 * DECISIONS #105: while a sync runs, /sync shows how long it has been running, and a bank's
 * pause counts down to the end the server stamped (`waitUntil`). The simulated runner never
 * pauses, so this needs the real-events runner over a stubbed wire (the route layering is the
 * one hapoalim-banner.realsync.spec.ts documents). The times are set on the first status poll,
 * so a slow first compile of /sync cannot eat the pause before the screen is up.
 */

const ID = {
  first: 'e2ed0008-aaaa-aaaa-aaaa-aaaaaaaaaaa1',
  second: 'e2ed0008-bbbb-bbbb-bbbb-bbbbbbbbbbb2',
};

const accountsConfig = {
  budgetName: 'E2E Sync Timers Budget',
  mappings: [
    {
      ynabAccountId: ID.first,
      ynabAccountName: 'Visa - 7101',
      provider: 'visaCal',
      itemName: 'Visa-Alex',
      owner: 'Alex',
      kind: 'card',
    },
    {
      ynabAccountId: ID.second,
      ynabAccountName: 'Visa - 7102',
      provider: 'visaCal',
      itemName: 'Visa-Sam',
      owner: 'Sam',
      kind: 'card',
    },
  ],
};

seedRealSyncAccounts(accountsConfig);

/** The whole seconds in a "Waiting N s" row. */
async function secondsIn(row: Locator): Promise<number> {
  const match = /Waiting (\d+) s/.exec((await row.textContent()) ?? '');
  return match ? Number(match[1]) : Number.NaN;
}

test('the running time counts up and a bank pause counts down, then the finished time takes over', async ({
  page,
}) => {
  const counts = { safetyNet: 0, syncPost: 0, statusGet: 0 };
  await installOneZeroSafetyNet(page, counts);

  const jobId = 'e2e-timer-job-1';
  let startedAt: number | undefined;
  let waitUntil: number | undefined;
  let finished = false;

  await page.route('**/api/sync', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    counts.syncPost++;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ jobId }),
    });
  });

  await page.route('**/api/sync/status**', async (route) => {
    counts.statusGet++;
    // The browser and this test share the machine's clock, as the app and its server do.
    startedAt ??= Date.now() - 65_000;
    waitUntil ??= Date.now() + 30_000;
    const state = {
      jobId,
      status: finished ? 'done' : 'running',
      startedAt,
      ...(finished ? { finishedAt: startedAt + 161_000 } : {}),
      accounts: [
        {
          accountId: ID.first,
          name: 'Visa - 7101',
          provider: 'visaCal',
          phase: 'done',
          fetched: 4,
          matched: 4,
          neu: 0,
          pending: 0,
        },
        {
          accountId: ID.second,
          name: 'Visa - 7102',
          provider: 'visaCal',
          ...(finished
            ? { phase: 'done', fetched: 2, matched: 2, neu: 0, pending: 0 }
            : { phase: 'waiting', fetched: 0, waitMs: 45_000, waitUntil }),
        },
      ],
    };
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(state),
    });
  });

  await launchSyncAll(page);
  await expect.poll(() => counts.statusGet).toBeGreaterThanOrEqual(1);

  // The run's time, from the server's start, ticking between polls.
  const running = page.getByText(/^Running for 1m \d\ds$/);
  await expect(running).toBeVisible();
  const firstRunning = await running.textContent();
  await expect.poll(() => running.textContent()).not.toBe(firstRunning);

  // The waiting row counts down, and so does the line naming the bank.
  const row = page.getByText(/^Waiting \d+ s$/);
  await expect(row).toBeVisible();
  const firstLeft = await secondsIn(row);
  expect(firstLeft).toBeGreaterThan(0);
  expect(firstLeft).toBeLessThanOrEqual(30);
  await expect(page.getByText(/^Waiting \d+ s before the next Visa Cal sign-in…$/)).toBeVisible();
  await expect.poll(() => secondsIn(row)).toBeLessThan(firstLeft);

  // Once the job ends the live line goes, and the finished time takes its place.
  finished = true;
  await expect(page.getByText('Finished in 2m 41s')).toBeVisible();
  await expect(page.getByText(/^Running for/)).toHaveCount(0);

  expect(counts.safetyNet).toBe(0);
});
