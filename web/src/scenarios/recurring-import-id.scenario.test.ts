// @vitest-environment node
/**
 * Scenario K — a recurring payment whose provider reference repeats reaches YNAB.
 *
 * Bank Hapoalim's `identifier` is the bank's reference number, and for a recurring payment that
 * is a stable counterparty/agreement code, not a per-transaction id: `40000101` is ביטוח רכב
 * EVERY month, `400202` a utility bill every month. While the import id was
 * `ys:<provider>:<identifier>`, the first create reserved the string and YNAB refused every later
 * instance as a `duplicate_import_id` — the import route marked the row `skipped`, nothing
 * durable recorded it, and the next sync offered it again. Forever. The transaction never
 * reached the budget.
 *
 * Two halves, both red before the id gained a date and an amount:
 *   1. matching — the new instance must be OFFERED, not swallowed as `matched` against the
 *      earlier row it shares a reference with (the legacy-id date guard);
 *   2. import — it must be CREATED, not refused as a duplicate.
 *
 * Same two mocked seams as every other scenario (`@/lib/project-root`, `@/lib/ynab`); the worker,
 * the matcher, the session store and the import route are all production code. `FakeYnab` models
 * YNAB's real reserved-import_id behaviour, including that a delete never frees the string.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { patchRow, importSession, closeSession } from './harness/routes';
import { advanceMinutes } from './harness/clock';
import type { ImportRouteResponse } from '@sync/types';

/** The one reference Hapoalim puts on every instance of this payment. */
const RECURRING_REF = '40000101';
/** The id this pipeline wrote for the earlier instance, before ids carried a date and amount. */
const LEGACY_ID = `ys:max:${RECURRING_REF}`;
/** Derived from the pinned clock (`harness/clock.ts`) and the Max account, as in every scenario. */
const SESSION_ID = '2026-06-01T09-00-00_max_7101A';

describe('scenario K: a payment sharing one provider reference still imports', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('offers and creates the new instance, with the earlier one in YNAB under the same reference', async () => {
    // Arrange — the earlier instance is already in the budget carrying the LEGACY id. It sits
    // inside the matcher's history window (which starts HISTORY_LOOKBACK_DAYS before the fetch
    // window), so the import_id tier really does see it — that is the point.
    s.ynab.seed({
      id: 'earlier-1',
      account_id: 'aa000001-0000-4000-8000-000000000001',
      date: '2026-04-30',
      amount: -318000,
      cleared: 'cleared',
      import_id: LEGACY_ID,
      category_id: 'cat-groceries',
      payee_name: 'ביטוח רכב',
    });

    s.scraper.set('max', [
      bankRow({
        date: '2026-05-19',
        amount: -318,
        description: 'ביטוח רכב',
        identifier: RECURRING_REF,
      }),
    ]);

    // Act 1 — sync.
    expect((await s.sync()).sessionIds).toEqual([SESSION_ID]);
    const session = await s.readSession(SESSION_ID);

    // Assert 1 — a SEPARATE, offerable transaction. Without the date guard the legacy id matched
    // the April row and this May payment was classified `matched`: silently never offered.
    expect(session.stats).toEqual({
      totalFetched: 1,
      matched: 0,
      pendingMatches: 0,
      new: 1,
      skipped: 0,
    });
    expect(session.newTransactions[0]?.provider.date).toBe('2026-05-19');
    expect(session.newTransactions[0]?.provider.identifier).toBe(RECURRING_REF);

    // Act 2 — categorize, approve, import.
    await patchRow(SESSION_ID, 'new-1', {
      categoryId: 'cat-groceries',
      categoryName: '🍎 Groceries',
      reviewStatus: 'approved',
    });
    const imported = await importSession<ImportRouteResponse>(SESSION_ID);

    // Assert 2 — created, and NOT refused as a duplicate. This is the half the owner hit: the
    // row was approved every sync, skipped as a duplicate every sync, and came back every sync.
    expect(imported.body).toEqual({
      created: 1,
      updated: 0,
      errors: [],
      duplicateImportIds: [],
      duplicateRowIds: [],
    });

    // Assert 3 — the two instances carry DIFFERENT ids in the budget, which is the whole fix.
    const created = s.ynab.created();
    expect(created).toHaveLength(1);
    expect(created[0]?.import_id).not.toBe(LEGACY_ID);
    expect(created[0]?.date).toBe('2026-05-19');

    // Assert 4 — on disk the row is imported, not skipped.
    const final = await s.readSession(SESSION_ID);
    expect(final.status).toBe('imported');
    expect(final.newTransactions[0]?.reviewStatus).toBe('imported');
  });

  it('creates both rows of one fetch that share a reference AND a date', async () => {
    // The same-payee pair: identifier 40000404 on two rows of the SAME fetch, differing only in
    // amount. They built one id, so YNAB could only ever create one of them.
    const shared = { identifier: '40000404', description: 'הלוואה מסלול ג', date: '2026-05-05' };
    s.scraper.set('max', [
      bankRow({ ...shared, amount: -1187.42 }),
      bankRow({ ...shared, amount: -362.18 }),
    ]);

    expect((await s.sync()).sessionIds).toEqual([SESSION_ID]);
    expect((await s.readSession(SESSION_ID)).stats.new).toBe(2);

    for (const rowId of ['new-1', 'new-2']) {
      await patchRow(SESSION_ID, rowId, {
        categoryId: 'cat-groceries',
        categoryName: '🍎 Groceries',
        reviewStatus: 'approved',
      });
    }
    const imported = await importSession<ImportRouteResponse>(SESSION_ID);

    expect(imported.body).toMatchObject({ created: 2, duplicateRowIds: [] });
    expect(new Set(s.ynab.created().map((t) => t.import_id)).size).toBe(2);
  });

  it('after reconciling one of two same-reference rows, re-offers the OTHER — not the reconciled one', async () => {
    // A Hapoalim case, replayed here on the Max fixture account: two payments to one payee,
    // one reference, one day, −1900 (listed FIRST by the bank) and −2800. The −2800 one matched
    // a scheduled YNAB row and was imported as a pending update. On the next sync the
    // −1900 row claimed that reconciled row through the ledger (the key is reference|date, shared
    // by both) and was silently `matched` — never imported — while −2800 came back as NEW.
    const shared = { identifier: '40000303', description: 'המוסך', date: '2026-05-10' };
    s.ynab.seed({
      id: 'sched-garage_2026-05-10',
      account_id: 'aa000001-0000-4000-8000-000000000001',
      date: '2026-05-10',
      amount: -2800000,
      payee_name: 'המוסך',
      category_id: 'cat-groceries',
      cleared: 'uncleared',
      import_id: null,
    });
    s.scraper.set('max', [
      bankRow({ ...shared, amount: -1900 }),
      bankRow({ ...shared, amount: -2800 }),
    ]);

    // Sync 1 — −2800 is a pending update onto the scheduled row, −1900 is new.
    expect((await s.sync()).sessionIds).toEqual([SESSION_ID]);
    const first = await s.readSession(SESSION_ID);
    expect(first.pendingUpdates.map((r) => r.provider.amount)).toEqual([-2800]);
    expect(first.newTransactions.map((r) => r.provider.amount)).toEqual([-1900]);

    // Import ONLY the pending update, then finish the review (−1900 left for later).
    const patched = await patchRow(SESSION_ID, 'upd-1', {
      categoryId: 'cat-groceries',
      categoryName: '🍎 Groceries',
      reviewStatus: 'approved',
    });
    expect(patched.status).toBe(200);
    expect((await importSession<ImportRouteResponse>(SESSION_ID)).body).toMatchObject({
      created: 0,
      updated: 1,
      errors: [],
    });
    await closeSession(SESSION_ID);

    // Sync 2 — the reconciled row stays with −2800; −1900 is the one offered.
    advanceMinutes(10);
    const second = await s.sync();
    const sessionId2 = '2026-06-01T09-10-00_max_7101A';
    expect(second.sessionIds).toEqual([sessionId2]);
    const again = await s.readSession(sessionId2);
    expect(again.newTransactions.map((r) => r.provider.amount)).toEqual([-1900]);
    expect(again.stats).toMatchObject({ matched: 1, pendingMatches: 0, new: 1 });

    // And the update marked the reconciled row cleared — it reads the bank amount (the card
    // payments the owner saw left `uncleared`).
    expect(s.ynab.byId('sched-garage_2026-05-10')).toMatchObject({
      cleared: 'cleared',
      amount: -2800000,
    });
  });
});
