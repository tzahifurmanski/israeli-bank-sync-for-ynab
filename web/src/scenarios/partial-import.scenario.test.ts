// @vitest-environment node
/**
 * Scenario G + G2.
 *
 * G — one import failure (a pending split conversion YNAB silently doesn't apply on a
 * scheduled-occurrence composite id, per `FakeYnab`'s `ignoreSplitOnCompositeIds` option) lands
 * the session `partially_imported` with a per-row error; a SECOND row is clocked here too:
 * approved, then its only category cleared by a later PATCH — since `withApprovalDemotion`,
 * `src/sync/matcher.ts`), THAT patch demotes the row straight back to `pending` (the write
 * chokepoint in `web/src/lib/session-store.ts`'s `updateTransaction`), so it's simply excluded
 * from the import batch, not reported as an error — the "cleared-but-not-demoted" state this
 * scenario used to reach is exactly the bug the demotion closes, and is no longer reachable through the
 * ordinary row-PATCH API at all. Re-approving it (with its category) and re-importing creates
 * only the rows that were still missing — no duplicate of the one that already succeeded.
 *
 * G2 — an income-only category ("Inflow: Ready to Assign") is never allowed onto an EXPENSE
 * row in the first place: the row PATCH route now validates every `categoryId`
 * patch against `disallowedCategoryName` and REFUSES it with a 400 before it's ever written, so
 * the row never becomes `approved` with a disallowed category and there's nothing left for
 * `sanitizeSessionCategories`'s read-time heal to silently clean up. This fixes what used to be
 * a KNOWN BUG (the session would flip to `imported` while a healed row sat quietly `pending`
 * inside it, with no error anywhere) — the fix is enforcing the policy at the write boundary
 * instead of relying on a downstream heal to catch it after the fact.
 *
 * Same two mocked seams as the other scenarios (`@/lib/project-root`, `@/lib/ynab`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { T0 } from './harness/clock';
import { patchRow, importSession } from './harness/routes';
import type { ImportRouteResponse } from '@sync/types';

describe('scenario G: two per-row import failures → partially_imported → fix → re-import without duplicates', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current, { ynabOptions: { ignoreSplitOnCompositeIds: true } });
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('reports one missing-category row and one silently-unapplied split, then imports only what was still missing', async () => {
    // Arrange — a scheduled-occurrence (composite-id) NETFLIX pending placeholder + 3 rows: two
    // genuinely new, one (NETFLIX) matching the placeholder by date+amount.
    s.ynab.seed({
      id: 'sched-9_2026-05-27',
      account_id: 'aa000001-0000-4000-8000-000000000001',
      date: '2026-05-27',
      amount: -99000,
      payee_name: 'NETFLIX',
      category_id: 'cat-internet',
      category_name: 'Internet',
      cleared: 'uncleared',
      import_id: null,
    });
    s.scraper.set('max', [
      bankRow({ date: '2026-05-03', amount: -45, description: 'SPOTIFY', identifier: '7001' }),
      bankRow({
        date: '2026-05-04',
        amount: -60,
        description: 'APPLE.COM/BILL',
        identifier: '7002',
      }),
      bankRow({ date: '2026-05-27', amount: -99, description: 'NETFLIX', identifier: '7003' }),
    ]);

    // Act 1 — sync.
    const result = await s.sync();
    const sessionId = '2026-06-01T09-00-00_max_7101A';
    expect(result.sessionIds).toEqual([sessionId]);

    // Act 2 — approve SPOTIFY, then clear its category with a later PATCH — C4's
    // `withApprovalDemotion` demotes it back to `pending` right there, so it never reaches
    // import in a broken "approved but uncategorized" state; approve APPLE.COM/BILL with a
    // category; convert the NETFLIX pending row into a balanced split (against the YNAB
    // amount, −99000).
    await patchRow(sessionId, 'new-1', {
      categoryId: 'cat-internet',
      categoryName: 'Internet',
      reviewStatus: 'approved',
    });
    await patchRow(sessionId, 'new-1', { categoryId: null, categoryName: null });
    await patchRow(sessionId, 'new-2', {
      categoryId: 'cat-dining',
      categoryName: 'Going out/Dining Out',
      reviewStatus: 'approved',
    });
    await patchRow(sessionId, 'upd-1', {
      splitLines: [
        {
          lineId: 'sl-1',
          amount: -50000,
          categoryId: 'cat-internet',
          categoryName: 'Internet',
          memo: null,
        },
        {
          lineId: 'sl-2',
          amount: -49000,
          categoryId: 'cat-phone',
          categoryName: 'Phone',
          memo: null,
        },
      ],
      categoryId: null,
      categoryName: null,
      reviewStatus: 'approved',
    });

    // Act 3 — first import.
    const firstImport = await importSession<ImportRouteResponse>(sessionId);

    // Assert 1 — one row created (APPLE.COM/BILL), zero updated, ONE per-row error (the split
    // conversion). SPOTIFY (new-1) was demoted to `pending` by the Act 2 PATCH above, so it was
    // never in the approved set import reads at all — no error, nothing to report.
    expect(firstImport.body).toEqual({
      created: 1,
      updated: 0,
      errors: [
        {
          rowId: 'upd-1',
          error:
            'YNAB accepted the update but did not apply the split (this transaction may be a scheduled occurrence). Split it in YNAB directly.',
        },
      ],
      duplicateImportIds: [],
      duplicateRowIds: [],
    });
    const afterFirst = await s.readSession(sessionId);
    expect(afterFirst.status).toBe('partially_imported');
    expect(afterFirst.newTransactions.find((t) => t.rowId === 'new-2')?.reviewStatus).toBe(
      'imported'
    );
    expect(afterFirst.newTransactions.find((t) => t.rowId === 'new-1')?.reviewStatus).toBe(
      'pending'
    );
    expect(afterFirst.pendingUpdates.find((t) => t.rowId === 'upd-1')?.reviewStatus).toBe(
      'approved'
    );
    expect(await s.exists('data/sync-decisions.json')).toBe(false);
    expect(s.ynab.created()).toHaveLength(1);

    // Act 4 — fix both rows: re-approve SPOTIFY with its category back (it's `pending` after
    // the Act 2 demotion, so re-approving needs `reviewStatus` again this time); drop NETFLIX's
    // split for a plain category (the split-conversion path is what silently failed).
    await patchRow(sessionId, 'new-1', {
      categoryId: 'cat-internet',
      categoryName: 'Internet',
      reviewStatus: 'approved',
    });
    await patchRow(sessionId, 'upd-1', {
      splitLines: null,
      categoryId: 'cat-internet',
      categoryName: 'Internet',
    });

    // Act 5 — second import.
    const secondImport = await importSession<ImportRouteResponse>(sessionId);

    // Assert 2 — only the still-missing row is created; the update carries no subtransactions
    // (so no read-back is attempted this time).
    expect(secondImport.body).toEqual({
      created: 1,
      updated: 1,
      errors: [],
      duplicateImportIds: [],
      duplicateRowIds: [],
    });
    const createCalls = s.ynab.calls.filter((c) => c.method === 'createTransactions');
    expect(createCalls).toHaveLength(2);
    expect(createCalls[1]?.args[1]).toEqual([
      {
        account_id: 'aa000001-0000-4000-8000-000000000001',
        date: '2026-05-03',
        amount: -45000,
        payee_name: 'SPOTIFY',
        cleared: 'cleared',
        approved: false,
        category_id: 'cat-internet',
        import_id: 'ys:max:260503.7001.-45000',
      },
    ]);
    const updateCalls = s.ynab.calls.filter((c) => c.method === 'updateTransaction');
    expect(updateCalls[updateCalls.length - 1]?.args[2]).toEqual({
      payee_name: 'NETFLIX',
      category_id: 'cat-internet',
      approved: false,
      date: '2026-05-27', // bank truth, written on every non-split pending update
      amount: -99000,
      cleared: 'cleared', // the row reads the bank amount after the update
    });
    expect(s.ynab.created()).toHaveLength(2);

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
        providerKey: '7003|2026-05-27',
        ynabTransactionId: 'sched-9_2026-05-27',
        bankAmount: -99000,
        at: T0,
      },
    ]);
    const finalSession = await s.readSession(sessionId);
    expect(finalSession.status).toBe('imported');

    expect(s.ynab.mutatingCalls()).toEqual([
      'createTransactions',
      'updateTransaction',
      'getTransactionById',
      'createTransactions',
      'updateTransaction',
    ]);
  });
});

describe('scenario G2: an income-only category on an expense is refused before it is ever written', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('never sends "Inflow: Ready to Assign" to YNAB on a negative-amount row', async () => {
    // Arrange — one genuine income row and one expense row.
    s.scraper.set('max', [
      bankRow({ date: '2026-05-06', amount: 500, description: 'SALARY', identifier: '8001' }),
      bankRow({ date: '2026-05-07', amount: -80, description: 'BIT PAYMENT', identifier: '8002' }),
    ]);

    // Act 1 — sync.
    const result = await s.sync();
    const sessionId = '2026-06-01T09-00-00_max_7101A';
    expect(result.sessionIds).toEqual([sessionId]);

    // Act 2 — try to pick the income-only category on BOTH rows. The salary (income) row is
    // legitimate and succeeds; the PATCH route now REFUSES the same category on the expense row
    // outright — it never gets written or approved.
    const salaryPatch = await patchRow<{ categoryId: string | null }>(sessionId, 'new-1', {
      categoryId: 'cat-rta',
      categoryName: 'Inflow: Ready to Assign',
      reviewStatus: 'approved',
    });
    expect(salaryPatch.status).toBe(200);
    const bitPatch = await patchRow<{ error: string }>(sessionId, 'new-2', {
      categoryId: 'cat-rta',
      categoryName: 'Inflow: Ready to Assign',
      reviewStatus: 'approved',
    });
    expect(bitPatch.status).toBe(400);
    expect(bitPatch.body.error).toContain('income-only');
    const rawAfterPatch = await s.readSession(sessionId);
    expect(rawAfterPatch.newTransactions.find((t) => t.rowId === 'new-2')).toMatchObject({
      categoryId: null,
      reviewStatus: 'pending',
    });

    // Act 3 — import: BIT PAYMENT was never approved (its PATCH was refused), so only SALARY
    // reaches FakeYnab.
    const imported = await importSession<ImportRouteResponse>(sessionId);

    // Assert 1.
    expect(imported.body).toEqual({
      created: 1,
      updated: 0,
      errors: [],
      duplicateImportIds: [],
      duplicateRowIds: [],
    });
    const createCalls = s.ynab.calls.filter((c) => c.method === 'createTransactions');
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]?.args[1]).toEqual([
      {
        account_id: 'aa000001-0000-4000-8000-000000000001',
        date: '2026-05-06',
        amount: 500000,
        payee_name: 'SALARY',
        cleared: 'cleared',
        approved: false,
        category_id: 'cat-rta',
        import_id: 'ys:max:260506.8001.500000',
      },
    ]);
    expect(s.ynab.created().some((t) => t.amount < 0 && t.category_id === 'cat-rta')).toBe(false);
  });

  it('the PATCH route refuses an income-only category on an expense — the state is honest before import', async () => {
    // Minimal duplicate of the setup above, up to the same import — kept in its own `it` so it
    // stands as a single, clearly-labelled proof of the income-only category fix, separate from the assertions
    // on what actually reaches YNAB above.
    // Arrange — one genuine income row and one expense row.
    s.scraper.set('max', [
      bankRow({ date: '2026-05-06', amount: 500, description: 'SALARY', identifier: '8001' }),
      bankRow({ date: '2026-05-07', amount: -80, description: 'BIT PAYMENT', identifier: '8002' }),
    ]);

    // Act 1 — sync.
    const result = await s.sync();
    const sessionId = '2026-06-01T09-00-00_max_7101A';
    expect(result.sessionIds).toEqual([sessionId]);

    // Act 2 — the income row's PATCH succeeds; the expense row's identical PATCH is REFUSED
    // outright (400, "income-only") — it is never written, never approved.
    const salaryPatch = await patchRow(sessionId, 'new-1', {
      categoryId: 'cat-rta',
      categoryName: 'Inflow: Ready to Assign',
      reviewStatus: 'approved',
    });
    expect(salaryPatch.status).toBe(200);
    const bitPatch = await patchRow<{ error: string }>(sessionId, 'new-2', {
      categoryId: 'cat-rta',
      categoryName: 'Inflow: Ready to Assign',
      reviewStatus: 'approved',
    });
    expect(bitPatch.status).toBe(400);
    expect(bitPatch.body.error).toContain('income-only');

    // Act 3 — import: BIT PAYMENT was never approved, so it's simply left alone — untriaged,
    // exactly as it was right after sync. It will be offered again next sync (by design: an
    // untriaged row is never silently suppressed — see the sync-decisions ledger doc).
    await importSession<ImportRouteResponse>(sessionId);

    // Assert — the fix: SALARY imports; BIT PAYMENT is honestly `pending` with no category (it
    // was NEVER written with the disallowed one, so there's nothing to heal), and the session
    // still reports `imported` overall (a `pending` row alongside imported ones is the same
    // "close the loop, offer what's left next time" contract `isSessionDone`/the dashboard
    // already rely on elsewhere — it is not evidence of anything silently lost, unlike the old
    // healed-with-no-error shape this test used to pin).
    const finalSession = await s.readSession(sessionId);
    expect(finalSession.newTransactions.find((t) => t.rowId === 'new-1')?.reviewStatus).toBe(
      'imported'
    );
    expect(finalSession.newTransactions.find((t) => t.rowId === 'new-2')).toMatchObject({
      categoryId: null,
      categoryName: null,
      reviewStatus: 'pending',
    });
    expect(finalSession.status).toBe('imported');
  });
});
