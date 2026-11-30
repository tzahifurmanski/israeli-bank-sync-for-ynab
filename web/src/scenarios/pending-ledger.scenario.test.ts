// @vitest-environment node
/**
 * Scenario B — pending match → import-as-update → the
 * sync-decisions ledger on disk → a second sync counts it matched → closing + deleting the ledger
 * (the "escape hatch" AGENTS.md names: delete the entry to offer the row again) leaves the row MATCHED — the update marked it
 * cleared at the bank amount, so the cleared exact-amount tier still sees it (no duplicate) —
 * and un-clearing it in YNAB as well re-offers it as pending.
 *
 * Same two mocked seams as scenario A (`@/lib/project-root`, `@/lib/ynab`);
 * everything else — matching, the sync-decisions ledger read/write, the PATCH/
 * import/close routes — is production code.
 */
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { T0, advanceMinutes } from './harness/clock';
import { patchRow, importSession, closeSession } from './harness/routes';
import { DECISION_SCHEMA_VERSION } from '@sync/sync-decisions';
import type { ImportRouteResponse } from '@sync/types';

describe('scenario B: pending match → update → ledger → matched → escape hatch', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('reconciles a pending YNAB row via the ledger, then re-offers it once the ledger entry is removed', async () => {
    // Arrange — a pending (uncleared, no import_id) YNAB row and its matching bank row.
    s.ynab.seed({
      id: 'pend-1',
      account_id: 'aa000001-0000-4000-8000-000000000001',
      date: '2026-05-20',
      amount: -187360,
      payee_name: 'פרטנר',
      category_id: 'cat-phone',
      category_name: 'Phone',
      cleared: 'uncleared',
      import_id: null,
    });
    s.scraper.set('max', [
      bankRow({ date: '2026-05-21', amount: -187.36, description: 'פרטנר', identifier: '2001' }),
    ]);

    // Act 1 — first sync: the bank row matches the pending YNAB row.
    const first = await s.sync();
    const sessionId1 = '2026-06-01T09-00-00_max_7101A';

    // Assert 1.
    expect(first.events.find((e) => e.type === 'account-done')).toMatchObject({
      fetched: 1,
      matched: 0,
      neu: 0,
      pending: 1,
      sessionId: sessionId1,
    });
    const session1 = await s.readSession(sessionId1);
    expect(session1.stats).toEqual({
      totalFetched: 1,
      matched: 0,
      pendingMatches: 1,
      new: 0,
      skipped: 0,
    });
    expect(session1.pendingUpdates).toEqual([
      {
        rowId: 'upd-1',
        provider: {
          date: '2026-05-21',
          amount: -187.36,
          description: 'פרטנר',
          type: 'normal',
          identifier: '2001',
        },
        ynabTransaction: {
          id: 'pend-1',
          date: '2026-05-20',
          amount: -187360,
          payee_name: 'פרטנר',
          memo: null,
          import_id: null,
          category_id: 'cat-phone',
          category_name: 'Phone',
          cleared: 'uncleared',
        },
        payeeName: 'פרטנר',
        payeeAutoResolved: false,
        categorySuggestion: {
          categoryId: 'cat-phone',
          categoryName: 'Phone',
          source: 'payee_history',
          confidence: 'high',
          reason: 'Previously used 1 time(s) for "פרטנר" on expenses',
        },
        categoryId: 'cat-phone',
        categoryName: 'Phone',
        splitSuggestion: null,
        memo: null,
        bankMemo: null,
        reviewStatus: 'pending',
      },
    ]);

    // Act 2 — approve and import the pending update.
    await patchRow(sessionId1, 'upd-1', { reviewStatus: 'approved' });
    const imported = await importSession<ImportRouteResponse>(sessionId1);

    // Assert 2 — the exact updateTransaction call, no split read-back, and the FakeYnab row.
    expect(imported.body).toEqual({
      created: 0,
      updated: 1,
      errors: [],
      duplicateImportIds: [],
      duplicateRowIds: [],
    });
    const updateCalls = s.ynab.calls.filter((c) => c.method === 'updateTransaction');
    expect(updateCalls).toEqual([
      {
        method: 'updateTransaction',
        args: [
          'last-used',
          'pend-1',
          {
            payee_name: 'פרטנר',
            category_id: 'cat-phone',
            approved: false,
            // Bank truth: YNAB had the row a day early (05-20).
            date: '2026-05-21',
            amount: -187360,
            // The row reads the bank amount after the update, and the bank has posted it.
            cleared: 'cleared',
          },
        ],
      },
    ]);
    expect(s.ynab.calls.some((c) => c.method === 'getTransactionById')).toBe(false);
    expect(s.ynab.byId('pend-1')).toMatchObject({
      date: '2026-05-21',
      cleared: 'cleared',
      import_id: null,
    });

    // Assert 3 — the ledger, pretty-printed.
    const ledgerPath = path.join(s.dataDir, 'sync-decisions.json');
    const ledgerRaw = await readFile(ledgerPath, 'utf-8');
    expect(ledgerRaw.startsWith(`{\n  "schemaVersion": ${DECISION_SCHEMA_VERSION},`)).toBe(true);
    expect(JSON.parse(ledgerRaw)).toEqual({
      schemaVersion: DECISION_SCHEMA_VERSION,
      decisions: [
        {
          ynabAccountId: 'aa000001-0000-4000-8000-000000000001',
          providerKey: '2001|2026-05-21',
          ynabTransactionId: 'pend-1',
          bankAmount: -187360,
          at: T0,
        },
      ],
    });

    // Act 3 — a second sync: the ledger settles the pair, so it now counts as matched.
    advanceMinutes(10);
    const second = await s.sync();
    const sessionId2 = '2026-06-01T09-10-00_max_7101A';

    // Assert 4.
    expect(second.sessionIds).toEqual([sessionId2]);
    const session2 = await s.readSession(sessionId2);
    expect(session2.stats).toEqual({
      totalFetched: 1,
      matched: 1,
      pendingMatches: 0,
      new: 0,
      skipped: 0,
    });
    expect(session2.pendingUpdates).toEqual([]);

    // Act 4 — close the second session, then delete the ledger entry (the documented escape
    // hatch: "delete an entry from data/sync-decisions.json to have that row offered again").
    const closed = await closeSession<{ status: string; recorded: number; captureFailed: boolean }>(
      sessionId2
    );
    expect(closed.status).toBe(200);
    expect(closed.body).toEqual({ status: 'closed', recorded: 0, captureFailed: false });
    await s.rm('data/sync-decisions.json');

    // Act 5 — a third sync: the reconciliation is gone, but the row is now cleared at the bank
    // amount — matched, never a duplicate.
    advanceMinutes(10);
    const third = await s.sync();
    const sessionId3 = '2026-06-01T09-20-00_max_7101A';

    // Assert 5.
    expect(third.sessionIds).toEqual([sessionId3]);
    expect((await s.readSession(sessionId3)).stats).toMatchObject({
      matched: 1,
      pendingMatches: 0,
      new: 0,
    });

    // Act 6 — the user also un-clears the row in YNAB: the full escape hatch.
    await s.ynab.updateTransaction('last-used', 'pend-1', { cleared: 'uncleared' });
    advanceMinutes(10);
    const fourth = await s.sync();
    const sessionId4 = '2026-06-01T09-30-00_max_7101A';

    // Assert 6 — offered as a pending update again.
    expect(fourth.sessionIds).toEqual([sessionId4]);
    const session4 = await s.readSession(sessionId4);
    expect(session4.stats).toMatchObject({ pendingMatches: 1 });
    expect(session4.pendingUpdates[0]?.ynabTransaction.id).toBe('pend-1');
  });
  it("corrects a scheduled occurrence to the bank's date and amount and keeps the YNAB memo", async () => {
    // A scheduled YNAB row a day early, with an estimated amount and a memo the user typed.
    // Before 2026-09-27 the update kept the estimated date and replaced the memo with the
    // bank's text.
    s.ynab.seed({
      id: 'sched-7_2026-05-19',
      account_id: 'aa000001-0000-4000-8000-000000000001',
      date: '2026-05-19',
      amount: -2795000,
      payee_name: 'המוסך',
      memo: 'תשלום רבעון א׳',
      category_id: 'cat-phone',
      category_name: 'Phone',
      cleared: 'uncleared',
      import_id: null,
    });
    s.scraper.set('max', [
      bankRow({
        date: '2026-05-20',
        amount: -2800,
        description: 'המוסך',
        memo: 'עבור: ילארשי',
        identifier: '40000303',
      }),
    ]);

    await s.sync();
    const sessionId = '2026-06-01T09-00-00_max_7101A';
    const [row] = (await s.readSession(sessionId)).pendingUpdates;
    expect(row).toMatchObject({ memo: 'תשלום רבעון א׳', bankMemo: 'עבור: ילארשי' });

    await patchRow(sessionId, 'upd-1', { reviewStatus: 'approved' });
    await importSession<ImportRouteResponse>(sessionId);

    const [call] = s.ynab.calls.filter((c) => c.method === 'updateTransaction');
    expect(call?.args[2]).toEqual({
      payee_name: 'המוסך',
      category_id: 'cat-phone',
      approved: false,
      date: '2026-05-20',
      amount: -2800000,
      cleared: 'cleared',
      // No memo key: the row's memo IS the YNAB memo, so nothing to write.
    });
    expect(s.ynab.byId('sched-7_2026-05-19')).toMatchObject({
      date: '2026-05-20',
      amount: -2800000,
      memo: 'תשלום רבעון א׳',
      cleared: 'cleared',
    });
  });
});
