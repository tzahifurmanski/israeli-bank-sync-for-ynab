import { test, expect } from '@playwright/test';
import { blockRealSync } from './block-real-sync';
import { clearConfig, seedAccounts, seedConfigText } from './e2e-root';

/**
 * The dashboard tells a broken config file from a missing one, and says which file, where it
 * breaks and what to do, never a value from it (DECISIONS #122). The files live under the e2e
 * project root (web/e2e/e2e-root.ts), never the checkout's own.
 */

// Never let a reused real-flavored server drive real banks (see block-real-sync.ts).
test.beforeEach(async ({ page }) => blockRealSync(page));
test.afterEach(async () => {
  await clearConfig('accounts');
  await clearConfig('provider-rules');
});

/** Secret-shaped: if the page ever echoes the file, this shows up. */
const SECRET = 'S3CR3T-4580-7101';

const ACCOUNTS = {
  budgetName: 'E2E Config Budget',
  mappings: [
    {
      ynabAccountId: 'e2ed000c-0000-4000-8000-000000000001',
      ynabAccountName: 'Max - Config',
      provider: 'max',
      owner: 'Alex',
      kind: 'card',
    },
  ],
};

test('an accounts.json that is not JSON: the dashboard names the file and the place, never its text', async ({
  page,
}) => {
  await seedConfigText('accounts', `{\n  "budgetName": ${SECRET},\n  "mappings": []\n}\n`);

  await page.goto('/');

  await expect(
    page.getByRole('heading', { level: 1, name: 'config/accounts.json cannot be used' })
  ).toBeVisible();
  // Filtered by text: Next's own route announcer is an (empty) role="alert" too.
  const alert = page
    .getByRole('alert')
    .filter({ hasText: 'config/accounts.json is not valid JSON' });
  await expect(alert).toContainText(
    'config/accounts.json is not valid JSON at line 2, column 17: unexpected character.'
  );
  await expect(alert).toContainText('config/accounts.example.json shows the format');
  await expect(page.getByRole('link', { name: 'Sync sessions' })).toBeVisible();
  await expect(page.getByText('No accounts configured yet')).toHaveCount(0);
  expect(await page.content()).not.toContain(SECRET);
});

test('an accounts.json against its schema: the dashboard names the path', async ({ page }) => {
  await seedConfigText(
    'accounts',
    JSON.stringify({
      mappings: [{ ...ACCOUNTS.mappings[0], ynabAccountId: SECRET }],
    })
  );

  await page.goto('/');

  await expect(
    page.getByRole('alert').filter({ hasText: 'config/accounts.json does not match' })
  ).toContainText(
    'config/accounts.json does not match config/accounts.schema.json at /mappings/0/ynabAccountId: must be a YNAB account id'
  );
  expect(await page.content()).not.toContain(SECRET);
});

test('valid accounts with a broken provider-rules.json: the accounts show, and a dismissible notice names the file', async ({
  page,
}) => {
  await seedAccounts(ACCOUNTS);
  await seedConfigText(
    'provider-rules',
    JSON.stringify({
      providers: {
        max: { transferRules: [{ descriptionPattern: `(${SECRET}`, targetAccount: 'A' }] },
      },
    })
  );

  await page.goto('/');

  await expect(page.getByText('Max - Config').first()).toBeVisible();
  const notice = page.getByRole('alert', { name: 'A configuration file needs a fix' });
  await expect(notice).toContainText('config/provider-rules.json');
  await expect(notice).toContainText(
    'The file has an invalid regex (Unterminated group) in provider "max" transferRules[0].'
  );
  // Only the file with a problem: the missing optional files are a valid state.
  await expect(notice).not.toContainText('config/category-rules.json');
  expect(await page.content()).not.toContain(SECRET);

  // Every file's state stays one click away, quietly.
  await page.getByRole('button', { name: 'Configuration files' }).click();
  await expect(page.locator('#config-files-list')).toContainText('config/category-rules.json');
  await expect(page.locator('#config-files-list')).toContainText('Not present');

  await page.getByRole('button', { name: 'Dismiss the configuration notice' }).click();
  await expect(notice).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('Max - Config').first()).toBeVisible();
  await expect(page.getByRole('alert', { name: 'A configuration file needs a fix' })).toHaveCount(
    0
  );
});

test('a fresh checkout with only accounts.json: no attention notice, the files one click away', async ({
  page,
}) => {
  await seedAccounts(ACCOUNTS);

  await page.goto('/');

  await expect(page.getByText('Max - Config').first()).toBeVisible();
  await expect(page.getByRole('alert', { name: 'A configuration file needs a fix' })).toHaveCount(
    0
  );
  await expect(
    page.getByRole('status', { name: 'The app passes part of a configuration file over' })
  ).toHaveCount(0);
  const toggle = page.getByRole('button', { name: 'Configuration files' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(page.locator('#config-files-list')).toContainText('config/provider-rules.json');
});
