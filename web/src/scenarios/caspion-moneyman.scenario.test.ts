// @vitest-environment node
/**
 * Scenarios for a first sync against a budget populated by Caspion or moneyman.
 *
 * Neither tool writes a `ys:` import_id, and neither id shape can be rebuilt here,
 * so their rows match only by date (±1 day) and exact amount (`clearedDateAmountTier`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import path from 'node:path';
import { CHECKS_DIR } from '@sync/reconcile-check-io';
import { itemAt } from '@sync/test-support';
import { buildReconcileView } from '@/lib/reconcile-status';
import { advanceMinutes } from './harness/clock';
import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { bulk, closeSession, importSession, patchRow } from './harness/routes';
import { MAX_ACCOUNT } from './harness/run-sync';

const ACCOUNT_ID = MAX_ACCOUNT.ynabAccountId;
const SESSION_ID = '2026-06-01T09-00-00_max_7101A';

describe('coming from Caspion or moneyman: first sync against their rows', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current, {
      accountsJson: {
        budgetName: 'Scenario Budget',
        mappings: [
          {
            ynabAccountId: MAX_ACCOUNT.ynabAccountId,
            ynabAccountName: MAX_ACCOUNT.ynabAccountName,
            provider: MAX_ACCOUNT.provider,
            owner: 'Alex',
            kind: 'card',
          },
        ],
      },
    });
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  function seedAll(rows: Parameters<Scenario['ynab']['seed']>[0][]): void {
    for (const row of rows) s.ynab.seed(row);
  }

  it('matches a Caspion-shaped budget (with and without import_id) without offering duplicates', async () => {
    seedAll([
      {
        id: 'caspion-1',
        account_id: ACCOUNT_ID,
        date: '2026-05-14',
        amount: -45900,
        import_id: '2026-05-14-45.9SUPER MARKET TEL AVIV',
        payee_name: 'SUPER MARKET TEL AVIV',
        memo: 'רכישה בקופה',
        cleared: 'cleared',
        approved: false,
        category_id: 'cat-groceries',
        category_name: '🍎 Groceries',
      },
      {
        id: 'caspion-2',
        account_id: ACCOUNT_ID,
        date: '2026-05-15',
        amount: -120000,
        import_id: '2026-05-15-120BANK TRANSFER',
        payee_name: 'לטובת דני כהן',
        memo: 'לטובת דני כהן',
        cleared: 'cleared',
        approved: false,
        category_id: null,
      },
      {
        // Pre-December 2024 Caspion row: no import_id
        id: 'caspion-legacy-no-id',
        account_id: ACCOUNT_ID,
        date: '2026-05-16',
        amount: -89000,
        import_id: null,
        payee_name: 'PHARMACY TEL AVIV',
        memo: null,
        cleared: 'cleared',
        approved: false,
        category_id: 'cat-pharmacy',
        category_name: '🩺 Medical',
      },
    ]);

    s.scraper.set('max', [
      bankRow({
        date: '2026-05-14',
        amount: -45.9,
        description: 'SUPER MARKET TEL AVIV',
        memo: 'רכישה בקופה',
        identifier: '1001',
      }),
      bankRow({
        date: '2026-05-15',
        amount: -120,
        description: 'BANK TRANSFER',
        memo: 'לטובת דני כהן',
        identifier: '1002',
      }),
      bankRow({
        date: '2026-05-16',
        amount: -89,
        description: 'PHARMACY TEL AVIV',
        identifier: '1003',
      }),
    ]);

    expect((await s.sync()).sessionIds).toEqual([SESSION_ID]);
    const session = await s.readSession(SESSION_ID);

    expect(session.stats).toEqual({
      totalFetched: 3,
      matched: 3,
      pendingMatches: 0,
      new: 0,
      skipped: 0,
    });
    expect(session.newTransactions).toEqual([]);
    expect(session.pendingUpdates).toEqual([]);
  });

  it('matches a moneyman-shaped budget (hex and decimal import_ids, cleared and uncleared) without offering duplicates', async () => {
    seedAll([
      {
        id: 'mm-hex-cleared',
        account_id: ACCOUNT_ID,
        date: '2026-05-10',
        amount: -64500,
        import_id: 'f6d1f768a6250bb4989ffc56a407d957',
        payee_name: 'CAFE TEL AVIV',
        memo: 'קפה ומאפה',
        cleared: 'cleared',
        approved: false,
        category_id: null,
      },
      {
        // Non-completed row sent with no cleared value -> YNAB stores uncleared, but import_id is set
        id: 'mm-hex-uncleared',
        account_id: ACCOUNT_ID,
        date: '2026-05-11',
        amount: -210000,
        import_id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
        payee_name: 'ONLINE SHOP',
        memo: 'הזמנה',
        cleared: 'uncleared',
        approved: false,
        category_id: null,
      },
      {
        // Pre-late-September 2026 moneyman row: decimal integer as text
        id: 'mm-decimal',
        account_id: ACCOUNT_ID,
        date: '2026-05-12',
        amount: -35000,
        import_id: '987654321',
        payee_name: 'BUS TICKET',
        memo: null,
        cleared: 'cleared',
        approved: false,
        category_id: null,
      },
    ]);

    s.scraper.set('max', [
      bankRow({
        date: '2026-05-10',
        amount: -64.5,
        description: 'CAFE TEL AVIV',
        memo: 'קפה ומאפה',
        identifier: '2001',
      }),
      bankRow({
        date: '2026-05-11',
        amount: -210,
        description: 'ONLINE SHOP',
        memo: 'הזמנה',
        identifier: '2002',
      }),
      bankRow({
        date: '2026-05-12',
        amount: -35,
        description: 'BUS TICKET',
        identifier: '2003',
      }),
    ]);

    expect((await s.sync()).sessionIds).toEqual([SESSION_ID]);
    const session = await s.readSession(SESSION_ID);

    expect(session.stats).toEqual({
      totalFetched: 3,
      matched: 3,
      pendingMatches: 0,
      new: 0,
      skipped: 0,
    });
    expect(session.newTransactions).toEqual([]);
    expect(session.pendingUpdates).toEqual([]);
  });

  it('offers a row as new when the budget date is more than a day apart', async () => {
    seedAll([
      {
        id: 'mm-date-drift',
        account_id: ACCOUNT_ID,
        date: '2026-05-10',
        amount: -50000,
        import_id: 'f6d1f768a6250bb4989ffc56a407d957',
        payee_name: 'STORE',
        cleared: 'cleared',
        approved: false,
        category_id: null,
      },
    ]);

    s.scraper.set('max', [
      bankRow({
        date: '2026-05-12',
        amount: -50,
        description: 'STORE',
        identifier: '3001',
      }),
    ]);

    expect((await s.sync()).sessionIds).toEqual([SESSION_ID]);
    const session = await s.readSession(SESSION_ID);

    expect(session.stats).toEqual({
      totalFetched: 1,
      matched: 0,
      pendingMatches: 0,
      new: 1,
      skipped: 0,
    });
    expect(session.newTransactions).toHaveLength(1);
    expect(session.newTransactions[0]?.provider).toMatchObject({
      date: '2026-05-12',
      amount: -50,
      description: 'STORE',
    });
  });

  it('offers a row as new when the posted amount differs from the budget row', async () => {
    seedAll([
      {
        id: 'caspion-amount-drift',
        account_id: ACCOUNT_ID,
        date: '2026-05-14',
        amount: -100000,
        import_id: '2026-05-14-100FOREIGN SHOP',
        payee_name: 'FOREIGN SHOP',
        cleared: 'cleared',
        approved: false,
        category_id: null,
      },
    ]);

    s.scraper.set('max', [
      bankRow({
        date: '2026-05-14',
        amount: -103.5,
        description: 'FOREIGN SHOP',
        identifier: '3002',
      }),
    ]);

    expect((await s.sync()).sessionIds).toEqual([SESSION_ID]);
    const session = await s.readSession(SESSION_ID);

    expect(session.stats).toEqual({
      totalFetched: 1,
      matched: 0,
      pendingMatches: 0,
      new: 1,
      skipped: 0,
    });
    expect(session.newTransactions).toHaveLength(1);
    expect(session.newTransactions[0]?.provider).toMatchObject({
      date: '2026-05-14',
      amount: -103.5,
      description: 'FOREIGN SHOP',
    });
  });

  it('matches both same-day same-amount rows when both are in the budget', async () => {
    seedAll([
      {
        id: 'same-day-1',
        account_id: ACCOUNT_ID,
        date: '2026-05-18',
        amount: -40000,
        import_id: '2026-05-18-40COFFEE SHOP',
        payee_name: 'COFFEE SHOP',
        cleared: 'cleared',
        approved: false,
        category_id: null,
      },
      {
        id: 'same-day-2',
        account_id: ACCOUNT_ID,
        date: '2026-05-18',
        amount: -40000,
        import_id: '2026-05-18-40BAKERY',
        payee_name: 'BAKERY',
        cleared: 'cleared',
        approved: false,
        category_id: null,
      },
    ]);

    s.scraper.set('max', [
      bankRow({ date: '2026-05-18', amount: -40, description: 'COFFEE SHOP', identifier: '4001' }),
      bankRow({ date: '2026-05-18', amount: -40, description: 'BAKERY', identifier: '4002' }),
    ]);

    expect((await s.sync()).sessionIds).toEqual([SESSION_ID]);
    const session = await s.readSession(SESSION_ID);

    expect(session.stats).toEqual({
      totalFetched: 2,
      matched: 2,
      pendingMatches: 0,
      new: 0,
      skipped: 0,
    });
    expect(session.newTransactions).toEqual([]);
  });

  it('claims the one budget row for the first same-day same-amount bank row and offers the second as new', async () => {
    seedAll([
      {
        id: 'same-day-only-bakery',
        account_id: ACCOUNT_ID,
        date: '2026-05-18',
        amount: -40000,
        import_id: '2026-05-18-40BAKERY',
        payee_name: 'BAKERY',
        cleared: 'cleared',
        approved: false,
        category_id: null,
      },
    ]);

    // Fetch returns COFFEE SHOP (not in YNAB) before BAKERY (in YNAB).
    // Because clearedDateAmountTier does not compare payee names, COFFEE SHOP claims the
    // single YNAB row and BAKERY is offered as new.
    s.scraper.set('max', [
      bankRow({ date: '2026-05-18', amount: -40, description: 'COFFEE SHOP', identifier: '4001' }),
      bankRow({ date: '2026-05-18', amount: -40, description: 'BAKERY', identifier: '4002' }),
    ]);

    expect((await s.sync()).sessionIds).toEqual([SESSION_ID]);
    const session = await s.readSession(SESSION_ID);

    expect(session.stats).toEqual({
      totalFetched: 2,
      matched: 1,
      pendingMatches: 0,
      new: 1,
      skipped: 0,
    });
    expect(session.newTransactions).toHaveLength(1);
    expect(session.newTransactions[0]?.provider.description).toBe('BAKERY');
  });

  it('reports a balance-check mismatch when a matched moneyman uncleared row stays uncleared in YNAB', async () => {
    seedAll([
      {
        id: 'mm-hex-uncleared',
        account_id: ACCOUNT_ID,
        date: '2026-05-11',
        amount: -210000,
        import_id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
        payee_name: 'ONLINE SHOP',
        memo: 'הזמנה',
        cleared: 'uncleared',
        approved: false,
        category_id: null,
      },
    ]);

    s.scraper.set(
      'max',
      [
        bankRow({
          date: '2026-05-11',
          amount: -210,
          description: 'ONLINE SHOP',
          memo: 'הזמנה',
          identifier: '2002',
        }),
      ],
      { balance: -210 }
    );

    expect(
      (await s.sync(s.spec({ checksDir: path.join(s.root, ...CHECKS_DIR) }))).sessionIds
    ).toEqual([SESSION_ID]);
    const session = await s.readSession(SESSION_ID);
    expect(session.stats).toMatchObject({ matched: 1, new: 0 });

    const ynabRows = (await s.ynab.getTransactions('b', { accountId: ACCOUNT_ID })).transactions;
    expect(ynabRows.map((t) => t.cleared)).toEqual(['uncleared']);

    const view = itemAt(await buildReconcileView(), 0);
    expect(view.state).toBe('mismatch');
    expect(view.differenceMilli).toBe(210_000);
    expect(view.check?.atSourceNotInYnab).toEqual([]);
    expect(view.check?.clearedInYnabNotAtSource).toEqual([]);
    expect(view.check?.completedAtSourceUnclearedInYnab).toHaveLength(1);
    expect(view.check?.completedAtSourceUnclearedInYnab[0]).toMatchObject({
      amountMilli: -210_000,
      payee: 'ONLINE SHOP',
    });
  });

  it('shows the balance check as matching when the swapped same-day duplicate is approved', async () => {
    seedAll([
      {
        id: 'same-day-only-bakery',
        account_id: ACCOUNT_ID,
        date: '2026-05-18',
        amount: -40000,
        import_id: '2026-05-18-40BAKERY',
        payee_name: 'BAKERY',
        cleared: 'cleared',
        approved: false,
        category_id: null,
      },
    ]);

    s.scraper.set(
      'max',
      [
        bankRow({
          date: '2026-05-18',
          amount: -40,
          description: 'COFFEE SHOP',
          identifier: '4001',
        }),
        bankRow({ date: '2026-05-18', amount: -40, description: 'BAKERY', identifier: '4002' }),
      ],
      { balance: -80 }
    );

    expect(
      (await s.sync(s.spec({ checksDir: path.join(s.root, ...CHECKS_DIR) }))).sessionIds
    ).toEqual([SESSION_ID]);
    advanceMinutes(5);
    expect(
      (
        await patchRow(SESSION_ID, 'new-1', {
          categoryId: 'cat-dining',
          categoryName: 'Going out/Dining Out',
        })
      ).status
    ).toBe(200);
    expect((await bulk(SESSION_ID, 'approve-selected', ['new-1'])).body).toEqual({ updated: 1 });
    expect((await importSession(SESSION_ID)).status).toBe(200);

    const ynabRows = (await s.ynab.getTransactions('b', { accountId: ACCOUNT_ID })).transactions;
    expect(ynabRows.map((t) => [t.payee_name, t.amount, t.cleared])).toEqual([
      ['BAKERY', -40000, 'cleared'],
      ['BAKERY', -40000, 'cleared'],
    ]);

    const view = itemAt(await buildReconcileView(), 0);
    expect(view).toMatchObject({
      state: 'matches',
      differenceMilli: 0,
      check: {
        atSourceNotInYnab: [],
        clearedInYnabNotAtSource: [],
        completedAtSourceUnclearedInYnab: [],
      },
    });
  });

  it('collides across adjacent dates (±1 day) when only the later date is in YNAB', async () => {
    seedAll([
      {
        id: 'adj-only-bakery',
        account_id: ACCOUNT_ID,
        date: '2026-05-18',
        amount: -40000,
        import_id: '2026-05-18-40BAKERY',
        payee_name: 'BAKERY',
        cleared: 'cleared',
        approved: false,
        category_id: null,
      },
    ]);

    // Fetch returns 05-17 COFFEE SHOP before 05-18 BAKERY.
    // clearedDateAmountTier allows ±1 day in fetch order, so 05-17 claims 05-18 and
    // 05-18 BAKERY is offered as new.
    s.scraper.set('max', [
      bankRow({ date: '2026-05-17', amount: -40, description: 'COFFEE SHOP', identifier: '4101' }),
      bankRow({ date: '2026-05-18', amount: -40, description: 'BAKERY', identifier: '4102' }),
    ]);

    expect((await s.sync()).sessionIds).toEqual([SESSION_ID]);
    const session = await s.readSession(SESSION_ID);

    expect(session.stats).toEqual({
      totalFetched: 2,
      matched: 1,
      pendingMatches: 0,
      new: 1,
      skipped: 0,
    });
    expect(session.newTransactions).toHaveLength(1);
    expect(session.newTransactions[0]?.provider).toMatchObject({
      date: '2026-05-18',
      amount: -40,
      description: 'BAKERY',
    });
  });

  it('brings back an ignored duplicate as a pending update if the hand-entered missing charge is left uncleared', async () => {
    seedAll([
      {
        id: 'same-day-only-bakery',
        account_id: ACCOUNT_ID,
        date: '2026-05-18',
        amount: -40000,
        import_id: '2026-05-18-40BAKERY',
        payee_name: 'BAKERY',
        cleared: 'cleared',
        approved: false,
        category_id: null,
      },
    ]);

    const rows = [
      bankRow({ date: '2026-05-18', amount: -40, description: 'COFFEE SHOP', identifier: '4001' }),
      bankRow({ date: '2026-05-18', amount: -40, description: 'BAKERY', identifier: '4002' }),
    ];
    s.scraper.set('max', rows, { balance: -80 });

    const checksDir = path.join(s.root, ...CHECKS_DIR);
    expect((await s.sync(s.spec({ checksDir }))).sessionIds).toEqual([SESSION_ID]);

    // Ignore the offered duplicate (BAKERY) and close the session.
    expect((await bulk(SESSION_ID, 'skip-selected', ['new-1'])).body).toEqual({ updated: 1 });
    expect((await closeSession(SESSION_ID)).status).toBe(200);

    // User enters the missing charge (COFFEE SHOP) by hand in YNAB, leaving it uncleared.
    s.ynab.seed({
      id: 'manual-coffee-uncleared',
      account_id: ACCOUNT_ID,
      date: '2026-05-18',
      amount: -40000,
      import_id: null,
      payee_name: 'COFFEE SHOP',
      cleared: 'uncleared',
      approved: false,
      category_id: null,
    });

    // Balance check still shows a difference because the hand-entered row is uncleared.
    const view = itemAt(await buildReconcileView(), 0);
    expect(view.state).toBe('mismatch');
    expect(view.differenceMilli).toBe(40_000);

    // Next sync: COFFEE SHOP claims the old cleared BAKERY row; the ignored BAKERY bank row
    // matches the uncleared manual row via pendingDateAmountTier (separate ignore key).
    advanceMinutes(10);
    const SECOND_SESSION_ID = '2026-06-01T09-10-00_max_7101A';
    s.scraper.set('max', rows, { balance: -80 });
    expect((await s.sync(s.spec({ checksDir }))).sessionIds).toEqual([SECOND_SESSION_ID]);

    const second = await s.readSession(SECOND_SESSION_ID);
    expect(second.stats).toMatchObject({
      totalFetched: 2,
      matched: 1,
      pendingMatches: 1,
      new: 0,
      skipped: 0,
    });
    expect(second.pendingUpdates).toHaveLength(1);
    expect(second.pendingUpdates[0]?.provider.description).toBe('BAKERY');
    expect(second.pendingUpdates[0]?.ynabTransaction.id).toBe('manual-coffee-uncleared');
    expect(second.pendingUpdates[0]?.ynabTransaction.payee_name).toBe('COFFEE SHOP');
  });

  it('matches both rows cleanly and passes the balance check when the hand-entered missing charge is marked cleared', async () => {
    seedAll([
      {
        id: 'same-day-only-bakery',
        account_id: ACCOUNT_ID,
        date: '2026-05-18',
        amount: -40000,
        import_id: '2026-05-18-40BAKERY',
        payee_name: 'BAKERY',
        cleared: 'cleared',
        approved: false,
        category_id: null,
      },
    ]);

    const rows = [
      bankRow({ date: '2026-05-18', amount: -40, description: 'COFFEE SHOP', identifier: '4001' }),
      bankRow({ date: '2026-05-18', amount: -40, description: 'BAKERY', identifier: '4002' }),
    ];
    s.scraper.set('max', rows, { balance: -80 });

    const checksDir = path.join(s.root, ...CHECKS_DIR);
    expect((await s.sync(s.spec({ checksDir }))).sessionIds).toEqual([SESSION_ID]);
    expect((await bulk(SESSION_ID, 'skip-selected', ['new-1'])).body).toEqual({ updated: 1 });
    expect((await closeSession(SESSION_ID)).status).toBe(200);

    // User enters the missing charge by hand and marks it cleared.
    s.ynab.seed({
      id: 'manual-coffee-cleared',
      account_id: ACCOUNT_ID,
      date: '2026-05-18',
      amount: -40000,
      import_id: null,
      payee_name: 'COFFEE SHOP',
      cleared: 'cleared',
      approved: false,
      category_id: null,
    });

    advanceMinutes(10);
    const SECOND_SESSION_ID = '2026-06-01T09-10-00_max_7101A';
    s.scraper.set('max', rows, { balance: -80 });
    expect((await s.sync(s.spec({ checksDir }))).sessionIds).toEqual([SECOND_SESSION_ID]);

    const second = await s.readSession(SECOND_SESSION_ID);
    expect(second.stats).toEqual({
      totalFetched: 2,
      matched: 2,
      pendingMatches: 0,
      new: 0,
      skipped: 0,
    });
    expect(second.pendingUpdates).toEqual([]);
    expect(second.newTransactions).toEqual([]);

    const view = itemAt(await buildReconcileView(), 0);
    expect(view).toMatchObject({
      state: 'matches',
      differenceMilli: 0,
      check: {
        atSourceNotInYnab: [],
        clearedInYnabNotAtSource: [],
        completedAtSourceUnclearedInYnab: [],
      },
    });
  });
});
