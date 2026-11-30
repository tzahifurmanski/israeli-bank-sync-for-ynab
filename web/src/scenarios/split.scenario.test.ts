// @vitest-environment node
/**
 * Scenario F — split-transaction support
 * end to end: a NEW row created with `subtransactions[]`, a PENDING row
 * converted into a split (validated against the EXISTING YNAB amount, not the
 * bank amount — `expectedTotalMilliunits`), the import route's split
 * read-back verification, and a second sync mining both as learned
 * `splitShapes` (`buildSplitShapeMap`, matcher.ts).
 *
 * Same two mocked seams as the other scenarios (`@/lib/project-root`, `@/lib/ynab`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { T0, advanceMinutes } from './harness/clock';
import { patchRow, importSession } from './harness/routes';
import type { ImportRouteResponse } from '@sync/types';

describe('scenario F: split create + pending split conversion + read-back → learned shapes', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('creates a split, converts a pending row into a split validated against the YNAB amount, then learns both shapes', async () => {
    // Arrange — a pending YNAB row whose amount differs from the fuzzy-matching bank row
    // (−191.33 YNAB vs −187.36 bank, the example docs/reference/sync-logic.md gives), plus
    // an unrelated new row that will become a split on create.
    s.ynab.seed({
      id: 'pend-3',
      account_id: 'aa000001-0000-4000-8000-000000000001',
      date: '2026-05-22',
      amount: -191330,
      payee_name: 'פרטנר',
      category_id: 'cat-phone',
      category_name: 'Phone',
      cleared: 'uncleared',
      import_id: null,
    });
    s.scraper.set('max', [
      bankRow({ date: '2026-05-23', amount: -187.36, description: 'פרטנר', identifier: '6001' }),
      bankRow({ date: '2026-05-05', amount: -300, description: 'HOT MOBILE', identifier: '6002' }),
    ]);

    // Act 1 — sync.
    const first = await s.sync();
    const sessionId = '2026-06-01T09-00-00_max_7101A';

    // Assert 1.
    expect(first.sessionIds).toEqual([sessionId]);
    const session1 = await s.readSession(sessionId);
    expect(session1.stats).toEqual({
      totalFetched: 2,
      matched: 0,
      pendingMatches: 1,
      new: 1,
      skipped: 0,
    });
    expect(session1.pendingUpdates[0]?.ynabTransaction.amount).toBe(-191330);
    expect(session1.newTransactions[0]?.categoryId).toBeNull();

    // Act 2 — split the new row (HOT MOBILE), validated against the bank amount (−300 = −300000
    // milliunits): -120000 + -180000 balances exactly.
    const newSplit = await patchRow(sessionId, 'new-1', {
      splitLines: [
        {
          lineId: 'sl-1',
          amount: -120000,
          categoryId: 'cat-internet',
          categoryName: 'Internet',
          memo: null,
        },
        {
          lineId: 'sl-2',
          amount: -180000,
          categoryId: 'cat-phone',
          categoryName: 'Phone',
          memo: 'phone line',
        },
      ],
      reviewStatus: 'approved',
    });
    expect(newSplit.status).toBe(200);

    // Act 3 — split the pending row (פרטנר), validated against the YNAB amount (−191330, NOT
    // the bank's −187360). Negative control first: lines summing to −187360 (the bank amount)
    // leave a remainder against the YNAB total.
    const badSplit = await patchRow<{
      error: string;
      problems: Array<{ kind: string; remainder?: number }>;
    }>(sessionId, 'upd-1', {
      splitLines: [
        {
          lineId: 'sl-1',
          amount: -100000,
          categoryId: 'cat-internet',
          categoryName: 'Internet',
          memo: null,
        },
        {
          lineId: 'sl-2',
          amount: -87360,
          categoryId: 'cat-phone',
          categoryName: 'Phone',
          memo: null,
        },
      ],
    });
    expect(badSplit.status).toBe(400);
    expect(badSplit.body).toEqual({
      error: 'Invalid split lines',
      problems: [{ kind: 'unbalanced', remainder: -3970 }],
    });

    const goodSplit = await patchRow(sessionId, 'upd-1', {
      splitLines: [
        {
          lineId: 'sl-1',
          amount: -100000,
          categoryId: 'cat-internet',
          categoryName: 'Internet',
          memo: null,
        },
        {
          lineId: 'sl-2',
          amount: -91330,
          categoryId: 'cat-phone',
          categoryName: 'Phone',
          memo: null,
        },
      ],
      categoryId: null,
      categoryName: null,
      reviewStatus: 'approved',
    });
    expect(goodSplit.status).toBe(200);

    // Act 4 — import.
    const imported = await importSession<ImportRouteResponse>(sessionId);

    // Assert 2 — created 1, updated 1, no errors; exact call sequence including the read-back.
    expect(imported.body).toEqual({
      created: 1,
      updated: 1,
      errors: [],
      duplicateImportIds: [],
      duplicateRowIds: [],
    });
    expect(s.ynab.mutatingCalls()).toEqual([
      'createTransactions',
      'updateTransaction',
      'getTransactionById',
    ]);

    const createCalls = s.ynab.calls.filter((c) => c.method === 'createTransactions');
    expect(createCalls[0]?.args[1]).toEqual([
      {
        account_id: 'aa000001-0000-4000-8000-000000000001',
        date: '2026-05-05',
        amount: -300000,
        payee_name: 'HOT MOBILE',
        cleared: 'cleared',
        approved: false,
        category_id: null,
        subtransactions: [
          { amount: -120000, category_id: 'cat-internet' },
          { amount: -180000, category_id: 'cat-phone', memo: 'phone line' },
        ],
        import_id: 'ys:max:260505.6002.-300000',
      },
    ]);
    const updateCalls = s.ynab.calls.filter((c) => c.method === 'updateTransaction');
    expect(updateCalls[0]?.args[2]).toEqual({
      payee_name: 'פרטנר',
      category_id: null,
      subtransactions: [
        { amount: -100000, category_id: 'cat-internet' },
        { amount: -91330, category_id: 'cat-phone' },
      ],
      approved: false,
    });

    expect(s.ynab.byId('pend-3')).toMatchObject({
      amount: -191330,
      category_id: 'cat-split-pseudo',
    });
    expect(s.ynab.byId('pend-3')?.subtransactions).toHaveLength(2);
    const createdT1 = s.ynab.created().find((t) => t.payee_name === 'HOT MOBILE');
    expect(createdT1?.subtransactions).toHaveLength(2);

    // Assert 3 — the ledger and the session status.
    const ledger = await s.readJson<{
      decisions: Array<{
        ynabAccountId: string;
        providerKey: string;
        ynabTransactionId: string;
        at: string;
      }>;
    }>('data/sync-decisions.json');
    expect(ledger.decisions).toEqual([
      {
        ynabAccountId: 'aa000001-0000-4000-8000-000000000001',
        providerKey: '6001|2026-05-23',
        ynabTransactionId: 'pend-3',
        bankAmount: -187360,
        at: T0,
      },
    ]);
    const finalSession = await s.readSession(sessionId);
    expect(finalSession.status).toBe('imported');

    // Act 5 — a second sync: both bank rows now match existing (split) YNAB transactions, and
    // the newly-split history feeds `buildSplitShapeMap`.
    advanceMinutes(10);
    const second = await s.sync();
    const sessionId2 = '2026-06-01T09-10-00_max_7101A';

    // Assert 4.
    expect(second.sessionIds).toEqual([sessionId2]);
    const session2 = await s.readSession(sessionId2);
    expect(session2.stats).toEqual({
      totalFetched: 2,
      matched: 2,
      pendingMatches: 0,
      new: 0,
      skipped: 0,
    });
    // `buildSplitShapeMap` iterates the fetched-history array in FakeYnab's insertion order:
    // `pend-3` was seeded before the sync that created `HOT MOBILE`'s transaction (`t1`), and
    // `updateTransaction` on an existing id never moves it in Map iteration order — so פרטנר
    // (from `pend-3`) is mined first, `hot mobile` (from `t1`) second. NOT the reverse ordering
    // in the original design brief (flagged there as needing verification against
    // `buildSplitShapeMap`, matcher.ts:1178) — traced via FakeYnab#getTransactions/Map
    // insertion-order semantics + the import route's create-before-update call order.
    expect(session2.splitShapes?.map((sh) => sh.payeeName)).toEqual(['פרטנר', 'hot mobile']);
    const hotMobileShape = session2.splitShapes?.find((sh) => sh.payeeName === 'hot mobile');
    expect(hotMobileShape).toMatchObject({ total: -300000, count: 1, date: '2026-05-05' });
  });
});
