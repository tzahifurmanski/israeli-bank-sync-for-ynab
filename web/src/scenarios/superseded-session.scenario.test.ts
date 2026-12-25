// @vitest-environment node
/**
 * Scenario — the dashboard, the sync plan and `/review` agree on "what is waiting".
 *
 * Syncing one account twice without reviewing in between leaves TWO open sessions: every sync
 * writes its own, even a same-day re-sync over the same range (DECISIONS #101). The older one is
 * superseded: the dashboard and plan count only the newer one, and once the newer one is imported
 * the account reads up to date, instead of falling back to the older session's stale rows.
 *
 * Real worker → real session files → real dashboard/sessions/import routes. `/review`'s choice is
 * the shared `waitingSession` over the real `GET /api/sessions` summaries (the store's own call).
 *
 * Same two mocked seams as the other scenarios (`@/lib/project-root`, `@/lib/ynab`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { SEED_ACCOUNTS_JSON } from './harness/seeds';
import { MAX_ACCOUNT } from './harness/run-sync';
import { advanceMinutes } from './harness/clock';
import {
  bulk,
  closeSession,
  dashboard,
  importSession,
  listSessions,
  patchRow,
} from './harness/routes';
import { itemAt } from '@sync/test-support';
import { waitingSession } from '@sync/waiting-session';
import type { DashAccount } from '@sync/dashboard-view';
import type { SyncPlanItem } from '@sync/sync-plan';

interface DashboardResponse {
  accounts: DashAccount[];
  plan: SyncPlanItem[];
}

const DAY_MINUTES = 24 * 60;

describe('scenario: a newer session supersedes an older open one', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current, { accountsJson: SEED_ACCOUNTS_JSON });
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('counts only the newer session, and reads up to date once it is imported', async () => {
    // Day 1 — two rows, left unreviewed.
    s.scraper.set('max', [
      bankRow({ date: '2026-05-08', amount: -30, description: 'WOLT TLV', identifier: '9001' }),
      bankRow({ date: '2026-05-09', amount: -50, description: 'Super-Pharm', identifier: '9002' }),
    ]);
    const first = await s.sync(s.spec({ accounts: [MAX_ACCOUNT] }));

    // Day 2 — the lookback slid a day, and the bank has one more row: a SECOND session.
    advanceMinutes(DAY_MINUTES);
    s.scraper.set('max', [
      bankRow({ date: '2026-05-08', amount: -30, description: 'WOLT TLV', identifier: '9001' }),
      bankRow({ date: '2026-05-09', amount: -50, description: 'Super-Pharm', identifier: '9002' }),
      bankRow({ date: '2026-05-10', amount: -70, description: 'Aroma', identifier: '9003' }),
    ]);
    const second = await s.sync(
      s.spec({ accounts: [{ ...MAX_ACCOUNT, startDate: '2026-05-02' }] })
    );
    const [firstId] = first.sessionIds;
    const [secondId] = second.sessionIds;
    expect(firstId).toBeDefined();
    expect(secondId).toBeDefined();
    expect(secondId).not.toBe(firstId);

    // The two sessions, as /review's summaries see them: the older one is now closed.
    const listed = await listSessions();
    expect(
      listed.body.filter((x) => x.ynabAccountId === 'aa000001-0000-4000-8000-000000000001')
    ).toHaveLength(2);
    expect((await s.readSession(firstId ?? '')).status).toBe('closed');
    expect((await s.readSession(secondId ?? '')).status).toBe('pending_review');
    const reviewed = waitingSession(listed.body, { id: 'aa000001-0000-4000-8000-000000000001' });
    expect(reviewed?.id).toBe(secondId);
    const reviewedRows = (reviewed?.waiting.new ?? 0) + (reviewed?.waiting.pendingUpdates ?? 0);
    expect(reviewedRows).toBeGreaterThan(0);

    // Dashboard and plan show exactly what /review would load — not the sum of both sessions.
    const open = await dashboard<DashboardResponse>();
    const maxAcct = open.body.accounts.find((a) => a.id === 'aa000001-0000-4000-8000-000000000001');
    const maxPlan = open.body.plan.find((p) => p.acct === 'aa000001-0000-4000-8000-000000000001');
    expect(maxAcct).toMatchObject({ state: 'review', pending: reviewedRows });
    expect(maxPlan).toMatchObject({ neu: reviewed?.waiting.new, pending: 0 });

    // Import the newer session fully.
    const patched = await bulk<{ updated: number }>(secondId ?? '', 'approve-categorized');
    expect(patched.status).toBe(200);
    // Rows without a category are not approvable; give the account's rows the one they need.
    const session = await s.readSession(secondId ?? '');
    for (const row of session.newTransactions) {
      if (row.reviewStatus !== 'approved') {
        await patchRow(secondId ?? '', row.rowId, {
          categoryId: 'cat-dining',
          categoryName: 'Going out/Dining Out',
        });
      }
    }
    await bulk(secondId ?? '', 'approve-categorized');
    const imported = await importSession<{ errors: unknown[] }>(secondId ?? '');
    expect(imported.status).toBe(200);
    expect(imported.body.errors).toEqual([]);

    // The older open session is superseded: the account is up to date, not "review" again.
    const after = await dashboard<DashboardResponse>();
    expect(
      after.body.accounts.find((a) => a.id === 'aa000001-0000-4000-8000-000000000001')
    ).toMatchObject({
      state: 'fresh',
      pending: 0,
    });
    expect(
      after.body.plan.find((p) => p.acct === 'aa000001-0000-4000-8000-000000000001')
    ).toMatchObject({
      neu: 0,
      pending: 0,
    });
    const relisted = await listSessions();
    expect(
      waitingSession(relisted.body, { id: 'aa000001-0000-4000-8000-000000000001' })
    ).toBeNull();
  });

  // DECISIONS #101. On 2026-11-15 a morning and an afternoon Sync all had the same lookback, so
  // the same fetch range. The afternoon run reused the morning's empty open session instead of
  // writing its own: the sync screen said "1 new" and /review loaded 0 rows.
  it('a same-day re-sync over the same range writes its own session, and review loads its new row', async () => {
    // Morning: nothing new at the bank, so the session is open with no rows.
    s.scraper.set('max', []);
    const morning = await s.sync();
    const [morningId] = morning.sessionIds;
    expect(morningId).toBeDefined();
    const morningSession = await s.readSession(morningId ?? '');
    expect(morningSession.newTransactions).toHaveLength(0);

    // Afternoon, same day, same spec: the bank posted one row.
    advanceMinutes(7 * 60);
    s.scraper.set('max', [
      bankRow({ date: '2026-05-20', amount: -42, description: 'Aroma', identifier: '9101' }),
    ]);
    const afternoon = await s.sync();
    const [afternoonId] = afternoon.sessionIds;
    expect(afternoonId).toBeDefined();
    expect(afternoonId).not.toBe(morningId);
    const afternoonSession = await s.readSession(afternoonId ?? '');
    expect(afternoonSession.fetchDateRange).toEqual(morningSession.fetchDateRange);
    expect(afternoonSession.newTransactions.map((r) => r.provider.description)).toEqual(['Aroma']);

    // The sync screen's count, the session /review loads, and the dashboard all agree.
    expect(afternoon.events.find((e) => e.type === 'account-done')).toMatchObject({
      sessionId: afternoonId,
      neu: 1,
    });
    const reviewed = waitingSession((await listSessions()).body, {
      id: 'aa000001-0000-4000-8000-000000000001',
    });
    expect(reviewed).toMatchObject({ id: afternoonId, waiting: { new: 1 } });
    const open = await dashboard<DashboardResponse>();
    expect(
      open.body.accounts.find((a) => a.id === 'aa000001-0000-4000-8000-000000000001')
    ).toMatchObject({
      state: 'review',
      pending: 1,
    });
    expect(
      open.body.plan.find((p) => p.acct === 'aa000001-0000-4000-8000-000000000001')
    ).toMatchObject({ neu: 1 });
  });

  it('closing a superseded session records no ignore for its skipped rows', async () => {
    const { readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');

    s.scraper.set('max', [
      bankRow({ date: '2026-05-08', amount: -30, description: 'WOLT TLV', identifier: '9001' }),
    ]);
    const first = await s.sync(s.spec({ accounts: [MAX_ACCOUNT] }));
    const [firstId] = first.sessionIds;
    expect(firstId).toBeDefined();

    // Mark the row skipped in the first session without closing/importing it.
    const firstSession = await s.readSession(firstId ?? '');
    const rowId = firstSession.newTransactions[0]?.rowId;
    expect(rowId).toBeDefined();
    await patchRow(firstId ?? '', rowId ?? '', { reviewStatus: 'skipped' });

    // Second sync supersedes and closes the first session.
    advanceMinutes(DAY_MINUTES);
    const second = await s.sync(s.spec({ accounts: [MAX_ACCOUNT] }));
    const [secondId] = second.sessionIds;
    expect(secondId).toBeDefined();

    const closedFirst = await s.readSession(firstId ?? '');
    expect(closedFirst.status).toBe('closed');
    // The row is still offered in the second session (no ignore recorded).
    const secondSession = await s.readSession(secondId ?? '');
    expect(secondSession.newTransactions.map((r) => r.provider.description)).toEqual(['WOLT TLV']);
    expect(secondSession.ignoredRows).toBeUndefined();

    // Decisions ledger has no ignore entries (ignores live in `ignored`, not `decisions`).
    const ledgerPath = join(s.dataDir, 'sync-decisions.json');
    const readIgnoredCount = async () => {
      try {
        const raw = JSON.parse(await readFile(ledgerPath, 'utf-8')) as {
          ignored?: unknown[];
        };
        return (raw.ignored ?? []).length;
      } catch (error) {
        // No ledger yet means no ignore. One that cannot be read must not pass for that.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return 0;
      }
    };
    expect(await readIgnoredCount()).toBe(0);

    // Even if `/close` is called again on the superseded session, its skipped rows still
    // must not become ignores.
    const closed = await closeSession<{ status: string }>(firstId ?? '');
    expect(closed.status).toBe(200);
    expect(closed.body.status).toBe('closed');
    expect(await readIgnoredCount()).toBe(0);
  });

  it('refuses to import a session when YNAB_BUDGET_ID changed after the sync', async () => {
    const prevBudget = process.env.YNAB_BUDGET_ID;
    process.env.YNAB_BUDGET_ID = 'budget-a';
    try {
      s.scraper.set('max', [
        bankRow({ date: '2026-05-08', amount: -30, description: 'WOLT TLV', identifier: '9001' }),
      ]);
      const synced = await s.sync(s.spec({ accounts: [MAX_ACCOUNT], budgetId: 'budget-a' }));
      const [sessionId] = synced.sessionIds;
      expect(sessionId).toBeDefined();
      const syncedSession = await s.readSession(sessionId ?? '');
      expect(syncedSession.budgetId).toBe('budget-a');

      const { rowId } = itemAt(syncedSession.newTransactions, 0);
      await patchRow(sessionId ?? '', rowId, {
        categoryId: 'cat-dining',
        categoryName: 'Going out/Dining Out',
        reviewStatus: 'approved',
      });

      // Server restarts with a different budget id.
      process.env.YNAB_BUDGET_ID = 'budget-b';
      const res = await importSession<{ error: string }>(sessionId ?? '');
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/budget-a/);
      expect(res.body.error).toMatch(/budget-b/);
    } finally {
      if (prevBudget === undefined) delete process.env.YNAB_BUDGET_ID;
      else process.env.YNAB_BUDGET_ID = prevBudget;
    }
  });
});
