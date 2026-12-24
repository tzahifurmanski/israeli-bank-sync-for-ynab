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

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { MAX_ACCOUNT } from './harness/run-sync';

const ACCOUNT_ID = MAX_ACCOUNT.ynabAccountId;
const SESSION_ID = '2026-06-01T09-00-00_max_7101A';

describe('coming from Caspion or moneyman: first sync against their rows', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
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
});
