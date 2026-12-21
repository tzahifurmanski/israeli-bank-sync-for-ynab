import { test, expect } from '@playwright/test';
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { SESSIONS_DIR, sessionFile } from './e2e-root';
import { blockRealSync } from './block-real-sync';

test.beforeEach(async ({ page }) => blockRealSync(page));

/**
 * Feature e2e: build a split from a learned "how this payee is usually split"
 * suggestion, then import. The suggestion is carried at its OWN (learned) total — the row's
 * bank amount here (₪412.36) deliberately differs from the template total (₪352.40), so the
 * editor must show an outstanding remainder rather than silently rescale the template's two
 * amounts (see `buildSplitSuggestion`'s doc in src/sync/splits.ts for why rescaling would
 * invent a wrong number for a component that didn't actually change).
 *
 * The YNAB write is stubbed at `/api/sessions/:id/import` (the `transfer-review.spec.ts`
 * pattern) so a LOCAL `npx playwright test` never calls op/YNAB. `/api/ynab/accounts` is
 * stubbed too even though this spec never opens the transfer picker, per the project's
 * blanket e2e safety rule.
 */

const FIXTURE_ID = 'e2e-split-review';
const FIXTURE_PATH = sessionFile(FIXTURE_ID);

const cat = (id: string, name: string) => ({ id, name, fullName: `Everyday: ${name}` });

const fixtureSession = {
  id: FIXTURE_ID,
  createdAt: '2026-07-20T10:00:00.000Z',
  provider: 'isracard',
  ynabAccountId: '00000000-0000-0000-0000-0000000000dd',
  ynabAccountName: 'Isracard - 7105',
  fetchDateRange: { start: '2026-07-01', end: '2026-07-31' },
  stats: { totalFetched: 1, matched: 0, pendingMatches: 0, new: 1, skipped: 0 },
  newTransactions: [
    {
      rowId: 'n1',
      provider: {
        date: '2026-07-18',
        amount: -412.36,
        description: 'חברת ביטוח לדוגמה',
        type: 'normal',
        identifier: 'ic-split-1',
      },
      payeeName: 'חברת ביטוח לדוגמה',
      payeeAutoResolved: true,
      categorySuggestion: null,
      categoryId: null,
      categoryName: null,
      memo: null,
      reviewStatus: 'pending',
      splitSuggestion: {
        lines: [
          {
            lineId: 'sl-1',
            amount: -351400,
            categoryId: 'c-ins',
            categoryName: 'Insurance',
            memo: null,
          },
          {
            lineId: 'sl-2',
            amount: -1000,
            categoryId: 'c-med',
            categoryName: '🩺 Medical',
            memo: null,
          },
        ],
        source: 'payee_split_history',
        confidence: 'high',
        reason: 'חברת ביטוח לדוגמה is usually split this way (seen 4x)',
        templateTotal: -352400,
      },
    },
  ],
  pendingUpdates: [],
  skippedTransactions: [],
  categories: [
    {
      groupName: 'Everyday',
      groupId: 'g1',
      categories: [cat('c-ins', 'Insurance'), cat('c-med', '🩺 Medical')],
    },
  ],
  payeeCategoryMap: [],
  existingPayees: ['חברת ביטוח לדוגמה'],
  status: 'pending_review',
};

test.beforeEach(async () => {
  await mkdir(SESSIONS_DIR, { recursive: true });
  await writeFile(FIXTURE_PATH, JSON.stringify(fixtureSession, null, 2), 'utf8');
});

test.afterEach(async () => {
  await rm(FIXTURE_PATH, { force: true });
});

/** Row n1 as saved on disk, so a check proves the write and not just the optimistic UI. */
async function diskRow(): Promise<{
  splitLines?: Array<{ amount: number }>;
  reviewStatus: string;
}> {
  const raw = JSON.parse(await readFile(FIXTURE_PATH, 'utf8'));
  return raw.newTransactions.find((t: { rowId: string }) => t.rowId === 'n1');
}

test('build a split from a learned suggestion, then import (stubbed)', async ({ page }) => {
  // This spec never opens the transfer picker, but stub it anyway per the project's blanket
  // e2e safety rule (no unstubbed call should ever be ABLE to reach a real endpoint).
  await page.route('**/api/ynab/accounts', (route) => route.fulfill({ json: [] }));

  // Capture the PATCH that persists the split, then let it write to disk (mirrors
  // transfer-review.spec.ts's route.continue() pattern).
  const patches: Array<Record<string, unknown>> = [];
  await page.route(/\/api\/sessions\/[^/]+\/transaction\/[^/]+$/, async (route) => {
    if (route.request().method() === 'PATCH') patches.push(route.request().postDataJSON());
    await route.continue();
  });

  // Stub the YNAB write (never hit real YNAB from a local e2e).
  let importHit = false;
  await page.route(/\/api\/sessions\/[^/]+\/import$/, async (route) => {
    importHit = true;
    await route.fulfill({ json: { created: 1, updated: 0, errors: [], duplicateImportIds: [] } });
  });

  await page.goto(`/session/${FIXTURE_ID}`);
  const row = page.locator('tr[data-row-id="n1"]');
  await expect(row).toBeVisible({ timeout: 30_000 });

  // 2) No pre-filled "Split" category text; a "Set up split" affordance; Approve disabled —
  // the core assertion, which fails on both counts before this feature.
  await expect(row.getByText('Select category...')).toBeVisible();
  await expect(row.getByText('Split', { exact: true })).toHaveCount(0);
  const setupSplit = row.getByRole('button', { name: 'Set up split' });
  await expect(setupSplit).toBeVisible();
  const approve = row.getByRole('button', { name: 'Approve' });
  await expect(approve).toBeDisabled();

  // 3) Open the editor.
  await setupSplit.click();
  const editorRow = page.locator('tr[data-split-editor-for="חברת ביטוח לדוגמה"]');
  await expect(editorRow).toBeVisible();
  await expect(editorRow.locator('td[colspan]')).toHaveCount(1);
  await expect(editorRow.getByText('Split ₪412.36 across categories')).toBeVisible();

  // 10) Inline a11y spot-check: each split line's remove button has an accessible name.
  await expect(editorRow.getByRole('button', { name: 'Remove line 1' })).toBeVisible();
  await expect(editorRow.getByRole('button', { name: 'Remove line 2' })).toBeVisible();

  // 4) Pre-filled from the template verbatim (NOT rescaled to this row's ₪412.36 total) —
  // the deliberate non-rescaling design; the mismatch shows as an outstanding remainder.
  await expect(editorRow.getByLabel('Amount for line 1')).toHaveValue('351.40');
  await expect(editorRow.getByLabel('Amount for line 2')).toHaveValue('1.00');
  const remainingBtn = editorRow.getByRole('button', { name: 'Remaining ₪59.96' });
  await expect(remainingBtn).toBeVisible();
  const saveBtn = editorRow.getByRole('button', { name: 'Save split' });
  await expect(saveBtn).toBeDisabled();

  // 5) Click the Remaining chip → the last line absorbs it → Balanced → Save enables.
  await remainingBtn.click();
  await expect(editorRow.getByLabel('Amount for line 2')).toHaveValue('60.96');
  await expect(editorRow.getByText('Balanced ✓')).toBeVisible();
  await expect(saveBtn).toBeEnabled();

  // 6) Save → editor closes, cell shows the "Split · 2 lines" pill.
  await saveBtn.click();
  await expect(editorRow).toHaveCount(0);
  const pill = row.getByRole('button', { name: /Split · 2 lines/ });
  await expect(pill).toBeVisible();

  // 10) A11y spot-check: aria-expanded reflects the (closed) editor state, and toggles true
  // when the pill is reopened.
  await expect(pill).toHaveAttribute('aria-expanded', 'false');
  await pill.click();
  await expect(pill).toHaveAttribute('aria-expanded', 'true');
  await expect(editorRow).toBeVisible();
  await editorRow.getByRole('button', { name: 'Cancel' }).click();
  await expect(editorRow).toHaveCount(0);
  await expect(pill).toHaveAttribute('aria-expanded', 'false');

  // 7) The persisted PATCH: milliunits amounts (parent sign applied), category cleared, and
  // the transfer trio cleared.
  const splitPatch = patches.find((p) => Array.isArray(p.splitLines));
  expect(splitPatch).toBeTruthy();
  const savedLines = splitPatch!.splitLines as Array<{ amount: number }>;
  expect(savedLines.map((l) => l.amount)).toEqual([-351400, -60960]);
  expect(splitPatch!.categoryId).toBeNull();
  expect(splitPatch!.categoryName).toBeNull();
  expect(splitPatch!.transferPayeeId).toBeNull();
  expect(splitPatch!.transferAccountId).toBeNull();
  expect(splitPatch!.transferAccountName).toBeNull();

  // 8) On-disk session JSON carries the same split lines, summing EXACTLY to the row's total —
  // proving the server-side allow-list persisted it (not just an optimistic client patch). The
  // pill above is optimistic and the PATCH was captured as it was SENT, so poll until the write
  // lands: one read raced it in CI (2026-11-15, "reading 'map'" of an unsaved row).
  const savedAmounts = async (): Promise<number[] | undefined> =>
    (await diskRow()).splitLines?.map((l: { amount: number }) => l.amount);
  await expect.poll(savedAmounts).toEqual([-351400, -60960]);
  const total = (await savedAmounts())!.reduce((acc, amount) => acc + amount, 0);
  expect(total).toBe(-412360);

  // 9) Approve is now enabled; approve it, then import (stubbed). Wait for the approval's write,
  // so the test never ends with it in flight.
  await expect(approve).toBeEnabled();
  await approve.click();
  await expect.poll(async () => (await diskRow()).reviewStatus).toBe('approved');
  await page.getByRole('button', { name: /Import All Approved \(1\)/ }).click();
  await page.getByRole('button', { name: /Import 1 Transaction/ }).click();
  await expect(page.getByText('Import Complete')).toBeVisible({ timeout: 15_000 });
  expect(importHit).toBe(true);
});
