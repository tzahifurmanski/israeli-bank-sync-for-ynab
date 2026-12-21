import { test, expect } from '@playwright/test';
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { SESSIONS_DIR, sessionFile } from './e2e-root';
import { blockRealSync } from './block-real-sync';

test.beforeEach(async ({ page }) => blockRealSync(page));

/**
 * GREEN regression spec for the mode-switch heal (`healStaleTransferPayee`, wired into
 * `applyRowUpdate` in `web/src/lib/session-store.ts`).
 *
 * The bug this guards against: `payee-autocomplete.tsx`'s `handleSelectAccount` sets
 * `payeeName: "Transfer : <account>"` when a row is marked an inter-account transfer. A PATCH
 * that later clears the transfer-target fields (`transferPayeeId`/`transferAccountId`/
 * `transferAccountName`, e.g. `CLEAR_TRANSFER`) without also supplying a fresh `payeeName` used
 * to leave that stale "Transfer : <account>" label in place forever, on what is now an ordinary,
 * non-transfer transaction.
 *
 * The fix lives at the one chokepoint every caller of `updateTransaction` goes through —
 * `applyRowUpdate` heals the payee back to the bank description whenever a patch clears
 * `transferPayeeId` to `null` while the row still carries a stale transfer-style payee name and
 * the patch itself doesn't set a new one. This spec proves that server-side heal directly: it
 * sends a PATCH that clears ONLY the transfer-target fields (no `payeeName`) and asserts the
 * row's persisted `payeeName` is restored to the bank description.
 *
 * Why the spec drives the PATCH endpoint directly instead of going through the picker UI: once a
 * row is flagged a transfer, `CategoryCell` hard-returns the locked "Transfer · N/A" pill
 * (`web/src/components/review/category-cell.tsx:112`, `if (isTransfer) { return
 * <TransferCategoryPill .../> }`) — there is no in-UI click path back to the plain category
 * picker while `isTransfer` is true. The only way out of transfer mode via the UI is the payee
 * picker itself, which always sets a fresh `payeeName` in the same update — so a UI-only flow
 * can never send a "clear the transfer, don't touch the payee" patch in the first place. That is
 * a genuine, verified property of the current UI, not an artifact of this test: it means a direct
 * PATCH (or any other API caller, e.g. `curl`) is the only way to exercise this exact patch
 * shape, which is exactly why the fix had to live server-side in `applyRowUpdate` rather than in
 * a client-side click handler.
 */

const FIXTURE_ID = 'e2e-transfer-mode-switch';
const FIXTURE_PATH = sessionFile(FIXTURE_ID);

const SELF = '00000000-0000-0000-0000-0000000000dd';
const OZ = '00000000-0000-0000-0000-0000000000ee';

const cat = (id: string, name: string) => ({ id, name, fullName: `Everyday: ${name}` });

const BANK_DESCRIPTION = 'Generic transfer test payment';

const fixtureSession = {
  id: FIXTURE_ID,
  createdAt: '2026-05-30T10:00:00.000Z',
  provider: 'hapoalim',
  ynabAccountId: SELF,
  ynabAccountName: 'Checking - Poalim',
  fetchDateRange: { start: '2026-05-01', end: '2026-05-31' },
  stats: { totalFetched: 1, matched: 0, pendingMatches: 0, new: 1, skipped: 0 },
  newTransactions: [
    {
      rowId: 'n1',
      provider: {
        date: '2026-05-20',
        amount: -10000,
        description: BANK_DESCRIPTION,
        type: 'normal',
        identifier: 'h-mode1',
      },
      payeeName: BANK_DESCRIPTION,
      payeeAutoResolved: false,
      categorySuggestion: null,
      categoryId: null,
      categoryName: null,
      memo: null,
      reviewStatus: 'pending',
    },
  ],
  pendingUpdates: [],
  skippedTransactions: [],
  categories: [{ groupName: 'Everyday', groupId: 'g1', categories: [cat('c1', 'Misc')] }],
  payeeCategoryMap: [],
  existingPayees: ['פוקס'],
  status: 'pending_review',
};

const accounts = [
  { id: SELF, name: 'Checking - Poalim', transferPayeeId: 'tp-self' },
  { id: OZ, name: 'Checking - One Zero', transferPayeeId: 'tp-oz' },
];

/**
 * What this spec reads back off disk. Deliberately NOT `typeof fixtureSession`: the transfer
 * fields don't exist in the seeded literal — the app adds them when the row is marked as a
 * transfer — so inferring from the fixture would make `transferPayeeId` a type error.
 */
interface PersistedRow {
  rowId: string;
  payeeName: string;
  transferPayeeId?: string | null;
}

async function readPersistedRow(): Promise<PersistedRow | undefined> {
  const raw = await readFile(FIXTURE_PATH, 'utf8');
  const session = JSON.parse(raw) as { newTransactions: PersistedRow[] };
  return session.newTransactions.find((t) => t.rowId === 'n1');
}

test.beforeEach(async () => {
  await mkdir(SESSIONS_DIR, { recursive: true });
  await writeFile(FIXTURE_PATH, JSON.stringify(fixtureSession, null, 2), 'utf8');
});

test.afterEach(async () => {
  await rm(FIXTURE_PATH, { force: true });
});

test('a patch that leaves transfer mode cannot leave the row carrying a transfer-payee label', async ({
  page,
}) => {
  // Feed the transfer picker.
  await page.route('**/api/ynab/accounts', (route) => route.fulfill({ json: accounts }));

  await page.goto(`/session/${FIXTURE_ID}`);
  const row = page.locator('tr[data-row-id="n1"]');
  await expect(row).toBeVisible({ timeout: 30_000 });

  // --- Mark the row as a transfer via the real picker (precondition) ---
  await row.getByText(BANK_DESCRIPTION).first().click();
  const payeeList = page.locator('[data-slot="command-list"]');
  await expect(payeeList.getByText('Checking - One Zero')).toBeVisible();

  // Wait for the transfer-marking PATCH to actually land on disk (the row's optimistic
  // DOM update is synchronous, but the persisted write is not) before firing the bridge
  // PATCH below — otherwise the two requests can race and the bridge's write can land
  // BEFORE the transfer-marking one, silently clobbering it back to "still a transfer".
  const transferPatchDone = page.waitForResponse(
    (res) =>
      res.url().includes(`/api/sessions/${FIXTURE_ID}/transaction/n1`) &&
      res.request().method() === 'PATCH'
  );
  await payeeList.getByText('Checking - One Zero').click();
  await transferPatchDone;

  // Precondition really happened: the row genuinely became a transfer.
  await expect(row.getByText('Transfer : Checking - One Zero')).toBeVisible();
  await expect(row.getByText('Transfer · N/A')).toBeVisible();

  // --- Bridge: clear ONLY the transfer-target fields — no `payeeName` — exactly the patch
  // shape `CLEAR_TRANSFER` alone produces, and (per the module doc above) the one shape no
  // UI click path can send while `isTransfer` is true. This is what drives
  // `applyRowUpdate`'s `healStaleTransferPayee` call directly. ---
  const patchUrl = `${new URL(page.url()).origin}/api/sessions/${FIXTURE_ID}/transaction/n1`;
  const bridgeRes = await page.request.patch(patchUrl, {
    data: { transferPayeeId: null, transferAccountId: null, transferAccountName: null },
  });
  expect(bridgeRes.ok()).toBeTruthy();

  await page.reload();
  await expect(row).toBeVisible({ timeout: 30_000 });

  // --- On disk: the heal restored the bank description and cleared the transfer target. ---
  // This is the load-bearing assertion — it pins the server-side chokepoint in
  // `applyRowUpdate` (web/src/lib/session-store.ts), independent of anything the UI renders.
  await expect
    .poll(async () => readPersistedRow().then((r) => r?.payeeName ?? null))
    .toBe(BANK_DESCRIPTION);

  const persistedRow = await readPersistedRow();
  expect(persistedRow?.transferPayeeId ?? null).toBeNull();

  // --- On screen: no stale "Transfer : …" label, and the payee cell shows the healed
  // bank description instead. ---
  await expect(row.getByText('Transfer · N/A')).toHaveCount(0);
  await expect(row.getByText(/^Transfer :/)).toHaveCount(0);
  await expect(row.getByText(BANK_DESCRIPTION).first()).toBeVisible();
});
