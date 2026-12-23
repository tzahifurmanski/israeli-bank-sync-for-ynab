// @vitest-environment node
/**
 * Scenario — a synced account is compared and reconciled without another sign-in.
 *
 * The REAL worker saves the bank's half beside the session, the REAL routes review and import the
 * rows, and the REAL view and commit judge the balance. One bank account and one card reconciled
 * by its bill walk the same path: sync, `waitingReview`, import, `matches`, reconcile, sync again,
 * still `reconciled`. The fake scraper counts the sign-ins: one per sync, none for a comparison.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import path from 'node:path';
import { CHECKS_DIR } from '@sync/reconcile-check-io';
import type { AccountSyncInput } from '@sync/run-account-sync';
import { itemAt } from '@sync/test-support';
import { commitReconcile } from '@/lib/reconcile-commit';
import { buildReconcileView, type ReconcileAccountView } from '@/lib/reconcile-status';
import { advanceMinutes } from './harness/clock';
import { bankRow, type CannedBalance } from './harness/fake-scraper';
import { bulk, closeSession, importSession, patchRow } from './harness/routes';
import { MAX_ACCOUNT, POALIM_ACCOUNT } from './harness/run-sync';
import { cleanupScenario, makeScenario, type Scenario } from './harness/scenario-root';

/** The day the card's next bill is charged; the clock is pinned at 2026-06-01. */
const BILL_DAY = '2026-06-10';

interface Case {
  name: string;
  account: AccountSyncInput;
  /** What the bank says with both rows done, -₪100.00 and -₪50.00. */
  balance: CannedBalance;
  /** The day a card bills its rows; a bank account has none. */
  billedOn?: string;
  /** What the person confirms in the Reconcile dialog beside the balance. */
  confirm: { expectedRows?: number; expectedBillingDate?: string };
}

const BANK: Case = {
  name: 'a bank account',
  account: POALIM_ACCOUNT,
  balance: { balance: -150 },
  confirm: {},
};
const CARD: Case = {
  name: 'a card reconciled by its bill',
  // The scenario budget has one card account; here it is synced as an Isracard card.
  account: { ...MAX_ACCOUNT, provider: 'isracard' },
  balance: {
    bills: [{ billingDate: `${BILL_DAY}T10:00:00.000Z`, shekel: 150, dollar: null, euro: null }],
    offCycleDebits: [],
  },
  billedOn: BILL_DAY,
  confirm: { expectedRows: 2, expectedBillingDate: BILL_DAY },
};

describe.each([BANK, CARD])('scenario: sync, then reconcile $name', (c) => {
  let s: Scenario;

  const sync = async (): Promise<string> => {
    const { sessionIds } = await s.sync(
      s.spec({ accounts: [c.account], checksDir: path.join(s.root, ...CHECKS_DIR) })
    );
    return itemAt(sessionIds, 0);
  };
  const view = async (): Promise<ReconcileAccountView> => itemAt(await buildReconcileView(), 0);
  const approve = async (sessionId: string, rowId: string): Promise<void> => {
    const patched = await patchRow(sessionId, rowId, {
      categoryId: 'cat-dining',
      categoryName: 'Going out/Dining Out',
    });
    expect(patched.status).toBe(200);
    expect((await bulk(sessionId, 'approve-selected', [rowId])).body).toEqual({ updated: 1 });
  };
  const approveBoth = async (sessionId: string): Promise<void> => {
    advanceMinutes(5);
    await approve(sessionId, 'new-1');
    await approve(sessionId, 'new-2');
    expect((await importSession(sessionId)).status).toBe(200);
  };
  const clearedStates = async (): Promise<string[]> =>
    (await s.ynab.getTransactions('b', { accountId: c.account.ynabAccountId })).transactions.map(
      (t) => t.cleared
    );

  beforeEach(async () => {
    s = await makeScenario(current, {
      accountsJson: {
        budgetName: 'Scenario Budget',
        mappings: [
          {
            ynabAccountId: c.account.ynabAccountId,
            ynabAccountName: c.account.ynabAccountName,
            provider: c.account.provider,
            owner: 'Alex',
            kind: c.billedOn === undefined ? 'bank' : 'card',
          },
        ],
      },
    });
    const billed = c.billedOn === undefined ? {} : { billedOn: c.billedOn };
    s.scraper.set(
      c.account.provider,
      [
        bankRow({
          date: '2026-05-10',
          amount: -100,
          description: 'Corner Cafe',
          identifier: '1001',
          ...billed,
        }),
        bankRow({
          date: '2026-05-12',
          amount: -50,
          description: 'Fuel Stop',
          identifier: '1002',
          ...billed,
        }),
      ],
      c.balance
    );
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('matches after the import, reconciles, and stays reconciled after the next sync', async () => {
    // 1. The sync saves the balance, and its rows wait: nothing is compared yet.
    const sessionId = await sync();
    expect(await view()).toMatchObject({
      state: 'waitingReview',
      differenceMilli: null,
      listsNotCompared: true,
      check: { savedBy: 'sync' },
    });

    // 2. A person approves and imports them, and the same balance now matches.
    await approveBoth(sessionId);
    const matching = await view();
    expect(matching).toMatchObject({
      state: 'matches',
      differenceMilli: 0,
      check: { atSourceNotInYnab: [], clearedInYnabNotAtSource: [] },
    });
    expect(matching).not.toHaveProperty('listsNotCompared');

    // 3. Reconcile, on the sync's own check.
    const result = await commitReconcile(c.account.ynabAccountId, {
      expectedClearedBalance: matching.check?.providerBalanceMilli ?? Number.NaN,
      checkedAt: matching.check?.checkedAt ?? '',
      ...c.confirm,
    });
    expect(result.reconciled).toBe(2);
    expect(await clearedStates()).toEqual(['reconciled', 'reconciled']);
    expect((await view()).state).toBe('reconciled');

    // 4. The next sync finds nothing new. Its newer check does not undo the reconcile.
    advanceMinutes(60);
    await sync();
    const after = await view();
    expect(after).toMatchObject({ state: 'reconciled', reconciledAt: result.reconciledAt });
    expect((after.check?.checkedAt ?? '') > result.reconciledAt).toBe(true);
    expect(after).not.toHaveProperty('laterSync');

    // Two syncs, two sign-ins: no comparison and no reconcile asked the bank.
    expect(s.scraper.calls).toHaveLength(2);
  });

  // A card's sync always has an answer, its list of bills, even an empty one.
  if (c === BANK) {
    it('says so when a later sync got no balance, and keeps the check', async () => {
      await approveBoth(await sync());
      const { check } = await view();
      advanceMinutes(60);
      const next = { date: '2026-05-20', amount: -30, description: 'Kiosk', identifier: '1003' };
      s.scraper.set(c.account.provider, [bankRow(next)]);
      const later = await sync();
      await approve(later, 'new-1');
      expect((await importSession(later)).status).toBe(200);

      const off = await view();
      expect(off).toMatchObject({ state: 'mismatch', differenceMilli: -30_000, laterSync: true });
      expect(off.check?.checkedAt).toBe(check?.checkedAt);
    });
  }

  it('is a mismatch when a row was ignored, and labels that row', async () => {
    const sessionId = await sync();
    advanceMinutes(5);
    await approve(sessionId, 'new-1');
    expect((await bulk(sessionId, 'skip-selected', ['new-2'])).body).toEqual({ updated: 1 });
    expect((await importSession(sessionId)).status).toBe(200);

    const off = await view();
    expect(off).toMatchObject({ state: 'mismatch', differenceMilli: 50_000 });
    expect(off.check?.atSourceNotInYnab).toEqual([
      expect.objectContaining({ amountMilli: -50_000, label: 'ignored' }),
    ]);
    expect(s.scraper.calls).toHaveLength(1);
  });

  it('names every ignored row although nothing reached YNAB and its balance did not move', async () => {
    const sessionId = await sync();
    expect((await view()).state).toBe('waitingReview');
    advanceMinutes(5);
    const skipped = await bulk(sessionId, 'skip-selected', ['new-1', 'new-2']);
    expect(skipped.body).toEqual({ updated: 2 });
    expect((await closeSession(sessionId)).status).toBe(200);

    const off = await view();
    expect(off).toMatchObject({ state: 'mismatch', differenceMilli: 150_000 });
    // The stored lists are empty: only the comparison made for this view can name the rows.
    expect(off.liveClearedMilli).toBe(off.check?.ynabClearedAtCheck);
    expect(off.check?.atSourceNotInYnab.map((r) => [r.amountMilli, r.label]).sort()).toEqual([
      [-100_000, 'ignored'],
      [-50_000, 'ignored'],
    ]);
    expect(s.scraper.calls).toHaveLength(1);
  });
});
