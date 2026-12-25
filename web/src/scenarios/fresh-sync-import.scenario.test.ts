// @vitest-environment node
/**
 * Scenario A — fresh sync → PATCH categorize → bulk
 * approve → import → imported → 409 on re-import.
 *
 * Exercises the REAL worker (`runSyncJob`), the REAL session file on disk, and
 * the REAL review routes end to end. The only two mocked seams are
 * `@/lib/project-root` (→ this scenario's temp root) and `@/lib/ynab` (→
 * `FakeYnab`) — everything else (matching, provider/category rules, session
 * writing, the PATCH/bulk/import routes) is production code.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { SEED_SUPERPHARM_HISTORY } from './harness/fixtures';
import { patchRow, bulk, importSession } from './harness/routes';
import type { ImportRouteResponse } from '@sync/types';

describe('scenario A: fresh sync → PATCH categorize → bulk approve → import', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('takes a fresh Max sync all the way to an imported session, then 409s a re-import', async () => {
    // Arrange — YNAB history (so Super-Pharm has a learned category) + 4 canned bank rows.
    s.ynab.seed(SEED_SUPERPHARM_HISTORY);
    s.scraper.set('max', [
      bankRow({ date: '2026-05-10', amount: -42.5, description: 'WOLT TLV', identifier: '1001' }),
      bankRow({ date: '2026-05-12', amount: -120, description: 'מאפה נאמן', identifier: '1002' }),
      bankRow({ date: '2026-05-15', amount: -50, description: 'Super-Pharm', identifier: '1003' }),
      bankRow({ date: '2026-05-16', amount: 0, description: 'דמי כרטיס', identifier: '1004' }),
    ]);

    // Act 1 — sync.
    const result = await s.sync();

    // Assert 1 — event shape, session/account-done events, the fetch call, and the window diag.
    expect(result.events.map((e) => e.type)).toEqual([
      'phase',
      'phase',
      'counts',
      'phase',
      'counts',
      'phase',
      'session',
      'account-done',
      'all-done',
    ]);
    const sessionId = '2026-06-01T09-00-00_max_7101A';
    expect(result.events.find((e) => e.type === 'session')).toEqual({
      v: 1,
      accountId: 'aa000001-0000-4000-8000-000000000001',
      type: 'session',
      sessionId,
    });
    expect(result.events.find((e) => e.type === 'account-done')).toEqual({
      v: 1,
      accountId: 'aa000001-0000-4000-8000-000000000001',
      type: 'account-done',
      fetched: 4,
      matched: 0,
      neu: 3,
      pending: 0,
      sessionId,
    });
    expect(s.scraper.calls).toEqual([
      {
        provider: 'max',
        startDate: '2026-04-30T21:00:00.000Z', // Israel day-start of 2026-05-01 (+3h summer)
        endDate: '2026-06-01T20:59:59.999Z', // Israel day-end of 2026-06-01 (+3h summer)
        itemName: undefined,
      },
    ]);
    expect(result.diag).toEqual(['[sync] max: 1 window (<=4mo) 2026-05-01..2026-06-01']);

    // Assert 2 — the raw session file on disk.
    const session = await s.readSession(sessionId);
    expect(session.status).toBe('pending_review');
    expect(session.createdAt).toBe('2026-06-01T09:00:00.000Z');
    expect(session.fetchDateRange).toEqual({ start: '2026-05-01', end: '2026-06-01' });
    expect(session.stats).toEqual({
      totalFetched: 4,
      matched: 0,
      pendingMatches: 0,
      new: 3,
      skipped: 1,
    });
    expect(session.skippedTransactions).toEqual([
      {
        transaction: {
          date: '2026-05-16',
          amount: 0,
          description: 'דמי כרטיס',
          type: 'normal',
          identifier: '1004',
        },
        reason: 'Card fee - zero amount',
      },
    ]);
    expect(session.existingPayees).toEqual(['Super-Pharm', 'פרטנר']);
    const fullNames = session.categories.flatMap((g) => g.categories.map((c) => c.fullName));
    expect(fullNames).toEqual(
      expect.arrayContaining([
        'Everyday / 🍎 Groceries',
        'Bills / Internet',
        'Bills / Phone',
        'Internal Master Category / Inflow: Ready to Assign',
      ])
    );
    expect(fullNames).not.toContain('Internal Master Category / Uncategorized');

    expect(session.newTransactions).toEqual([
      {
        rowId: 'new-1',
        provider: {
          date: '2026-05-10',
          amount: -42.5,
          description: 'WOLT TLV',
          type: 'normal',
          identifier: '1001',
        },
        payeeName: 'WOLT TLV',
        payeeAutoResolved: false,
        categorySuggestion: null,
        categoryId: null,
        categoryName: null,
        splitSuggestion: null,
        memo: null,
        reviewStatus: 'pending',
      },
      {
        rowId: 'new-2',
        provider: {
          date: '2026-05-12',
          amount: -120,
          description: 'מאפה נאמן',
          type: 'normal',
          identifier: '1002',
        },
        payeeName: 'מאפה נאמן',
        payeeAutoResolved: false,
        categorySuggestion: {
          categoryId: 'cat-groceries',
          categoryName: '🍎 Groceries',
          source: 'rule',
          confidence: 'medium',
          reason: 'Category rule: "מאפה" → "🍎 Groceries"',
        },
        categoryId: 'cat-groceries',
        categoryName: '🍎 Groceries',
        splitSuggestion: null,
        memo: null,
        reviewStatus: 'pending',
      },
      {
        rowId: 'new-3',
        provider: {
          date: '2026-05-15',
          amount: -50,
          description: 'Super-Pharm',
          type: 'normal',
          identifier: '1003',
        },
        payeeName: 'Super-Pharm',
        payeeAutoResolved: false,
        categorySuggestion: {
          categoryId: 'cat-pharmacy',
          categoryName: '🩺 Medical',
          source: 'payee_history',
          confidence: 'high',
          reason: 'Previously used 1 time(s) for "Super-Pharm" on expenses',
        },
        categoryId: 'cat-pharmacy',
        categoryName: '🩺 Medical',
        splitSuggestion: null,
        memo: null,
        reviewStatus: 'pending',
      },
    ]);

    // Act 2 — categorize the one row auto-categorization couldn't touch.
    const patched = await patchRow(sessionId, 'new-1', {
      categoryId: 'cat-dining',
      categoryName: 'Going out/Dining Out',
    });

    // Assert 3.
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ rowId: 'new-1', categoryId: 'cat-dining' });

    // Act 3 — bulk-approve: auto-categorized first (only Super-Pharm qualifies), then everything
    // else that now has a category.
    const autoApproved = await bulk<{ updated: number }>(sessionId, 'approve-auto-categorized');
    const categorized = await bulk<{ updated: number }>(sessionId, 'approve-categorized');

    // Assert 4.
    expect(autoApproved.body).toEqual({ updated: 1 });
    expect(categorized.body).toEqual({ updated: 2 });

    // Act 4 — import.
    const imported = await importSession<ImportRouteResponse>(sessionId);

    // Assert 5 — the exact createTransactions payload and the response.
    expect(imported.status).toBe(200);
    expect(imported.body).toEqual({
      created: 3,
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
        date: '2026-05-10',
        amount: -42500,
        payee_name: 'WOLT TLV',
        cleared: 'cleared',
        approved: false,
        category_id: 'cat-dining',
        import_id: 'ys:max:260510.1001.-42500',
      },
      {
        account_id: 'aa000001-0000-4000-8000-000000000001',
        date: '2026-05-12',
        amount: -120000,
        payee_name: 'מאפה נאמן',
        cleared: 'cleared',
        approved: false,
        category_id: 'cat-groceries',
        import_id: 'ys:max:260512.1002.-120000',
      },
      {
        account_id: 'aa000001-0000-4000-8000-000000000001',
        date: '2026-05-15',
        amount: -50000,
        payee_name: 'Super-Pharm',
        cleared: 'cleared',
        approved: false,
        category_id: 'cat-pharmacy',
        import_id: 'ys:max:260515.1003.-50000',
      },
    ]);
    expect(s.ynab.created().map((t) => t.id)).toEqual(['t1', 't2', 't3']);

    // Assert 6 — disk: every row imported, no alias/ledger files (no rename, no pending updates).
    const final = await s.readSession(sessionId);
    expect(final.status).toBe('imported');
    expect(final.newTransactions.every((t) => t.reviewStatus === 'imported')).toBe(true);
    expect(await s.exists('config/payee-aliases.json')).toBe(false);
    expect(await s.exists('data/sync-decisions.json')).toBe(false);

    // Act 5 / Assert 7 — a second import attempt is rejected.
    const reimport = await importSession<{ error: string }>(sessionId);
    expect(reimport.status).toBe(409);
    expect(reimport.body).toEqual({
      error: 'Session has already been imported',
      reason: 'alreadyImported',
    });
  });
});
