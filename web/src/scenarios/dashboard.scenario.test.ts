// @vitest-environment node
/**
 * Scenario H — the dashboard route
 * (`GET /api/dashboard`) through the real journey: never synced → in review →
 * fresh after import/close → stale again after the staleness threshold. Joins
 * `config/accounts.json` with real on-disk sessions through the pure
 * `buildDashboardAccounts`/`buildSyncPlan` (`src/sync/dashboard-view.ts`,
 * `src/sync/sync-plan.ts`).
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
import { SEED_SUPERPHARM_HISTORY, SEED_POALIM_PLACEHOLDER } from './harness/fixtures';
import { MAX_ACCOUNT, POALIM_ACCOUNT } from './harness/run-sync';
import { patchRow, bulk, importSession, closeSession, dashboard } from './harness/routes';
import type { ImportRouteResponse } from '@sync/types';
import type { DashAccount } from '@sync/dashboard-view';
import type { SyncPlanItem } from '@sync/sync-plan';
import { CONFIG_GUIDANCE } from '@sync/config-files';

interface DashboardResponse {
  accounts: DashAccount[];
  plan: SyncPlanItem[];
  budgetName: string;
}

describe('scenario H: the dashboard through the journey — never → review → fresh → stale', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current, { accountsJson: SEED_ACCOUNTS_JSON });
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('reflects each account through sync, review, import/close, and eventual staleness', async () => {
    // Arrange — a transfer placeholder on Poalim (as in scenario D) + Super-Pharm history on
    // Max, plus one bank row per account.
    s.ynab.seed(SEED_POALIM_PLACEHOLDER);
    s.ynab.seed(SEED_SUPERPHARM_HISTORY);
    s.scraper.set('max', [
      bankRow({ date: '2026-05-08', amount: -30, description: 'WOLT TLV', identifier: '9001' }),
      bankRow({ date: '2026-05-09', amount: -50, description: 'Super-Pharm', identifier: '9002' }),
    ]);
    s.scraper.set('hapoalim', [
      bankRow({
        date: '2026-05-12',
        amount: -3241.7,
        description: 'מקס איט פיננסים',
        identifier: '9003',
      }),
    ]);

    // Act 1 / Assert 1 — before any sync: both accounts "never" synced, stale, zero pending.
    const before = await dashboard<DashboardResponse>();
    expect(before.status).toBe(200);
    expect(before.body).toEqual({
      accounts: [
        {
          id: 'aa000003-0000-4000-8000-000000000003',
          name: 'Checking - Poalim',
          provider: 'hapoalim',
          kind: 'bank',
          owner: 'Shared',
          lastSync: 'never',
          state: 'stale',
          pending: 0,
        },
        {
          id: 'aa000001-0000-4000-8000-000000000001',
          name: 'Max - 7101 (A)',
          provider: 'max',
          kind: 'card',
          owner: 'Alex',
          lastSync: 'never',
          state: 'stale',
          pending: 0,
        },
      ],
      plan: [
        {
          acct: 'aa000003-0000-4000-8000-000000000003',
          name: 'Checking - Poalim',
          provider: 'hapoalim',
          fetched: 0,
          matched: 0,
          neu: 0,
          pending: 0,
        },
        {
          acct: 'aa000001-0000-4000-8000-000000000001',
          name: 'Max - 7101 (A)',
          provider: 'max',
          fetched: 0,
          matched: 0,
          neu: 0,
          pending: 0,
        },
      ],
      budgetName: 'Scenario Budget',
      // The scenario root has live rules files and no alias file yet (DECISIONS #122).
      configStatus: 'ok',
      configFiles: [
        { file: 'config/accounts.json', status: 'ok' },
        { file: 'config/provider-rules.json', status: 'ok' },
        { file: 'config/category-rules.json', status: 'ok' },
        {
          file: 'config/payee-aliases.json',
          status: 'missing',
          advice: CONFIG_GUIDANCE['payee-aliases'].missing,
        },
      ],
    });

    // Act 2 — sync both accounts.
    const result = await s.sync(s.spec({ accounts: [POALIM_ACCOUNT, MAX_ACCOUNT] }));
    // Sorted: the two banks sync at once (DECISIONS #102), so either session can come first.
    expect([...result.sessionIds].sort()).toEqual([
      '2026-06-01T09-00-00_hapoalim_Poalim',
      '2026-06-01T09-00-00_max_7101A',
    ]);
    const poalimId = '2026-06-01T09-00-00_hapoalim_Poalim';
    const maxId = '2026-06-01T09-00-00_max_7101A';

    // Assert 2 — both accounts now in review, with the fetched/matched/new/pending seed counts.
    const afterSync = await dashboard<DashboardResponse>();
    const poalimAcct = afterSync.body.accounts.find(
      (a) => a.id === 'aa000003-0000-4000-8000-000000000003'
    );
    const maxAcct = afterSync.body.accounts.find(
      (a) => a.id === 'aa000001-0000-4000-8000-000000000001'
    );
    expect(poalimAcct).toMatchObject({ lastSync: 'just now', state: 'review', pending: 1 });
    expect(maxAcct).toMatchObject({ lastSync: 'just now', state: 'review', pending: 2 });
    const poalimPlan = afterSync.body.plan.find(
      (p) => p.acct === 'aa000003-0000-4000-8000-000000000003'
    );
    const maxPlan = afterSync.body.plan.find(
      (p) => p.acct === 'aa000001-0000-4000-8000-000000000001'
    );
    expect(poalimPlan).toMatchObject({ fetched: 1, matched: 0, neu: 0, pending: 1 });
    expect(maxPlan).toMatchObject({ fetched: 2, matched: 0, neu: 2, pending: 0 });

    // Act 3 — skip the Poalim pending row. A skipped row still counts: the dashboard's waiting
    // count is every row not yet imported (`countWaitingRows`, docs/reference/sync-logic.md).
    const skipped = await bulk<{ updated: number }>(poalimId, 'skip-selected', ['upd-1']);
    expect(skipped.body).toEqual({ updated: 1 });
    const afterSkip = await dashboard<DashboardResponse>();
    expect(
      afterSkip.body.accounts.find((a) => a.id === 'aa000003-0000-4000-8000-000000000003')
    ).toMatchObject({
      state: 'review',
      pending: 1,
    });

    // Act 4 — categorize + import Max fully.
    await patchRow(maxId, 'new-1', {
      categoryId: 'cat-dining',
      categoryName: 'Going out/Dining Out',
    });
    const approved = await bulk<{ updated: number }>(maxId, 'approve-categorized');
    expect(approved.body).toEqual({ updated: 2 });
    const imported = await importSession<ImportRouteResponse>(maxId);
    expect(imported.body).toEqual({
      created: 2,
      updated: 0,
      errors: [],
      duplicateImportIds: [],
      duplicateRowIds: [],
    });

    // Assert 3 — Max goes fresh/calm; Poalim is still under review.
    const afterMaxImport = await dashboard<DashboardResponse>();
    expect(
      afterMaxImport.body.accounts.find((a) => a.id === 'aa000001-0000-4000-8000-000000000001')
    ).toMatchObject({
      state: 'fresh',
      pending: 0,
      lastSync: 'just now',
    });
    expect(
      afterMaxImport.body.plan.find((p) => p.acct === 'aa000001-0000-4000-8000-000000000001')
    ).toMatchObject({
      fetched: 0,
      matched: 0,
      neu: 0,
      pending: 0,
    });
    expect(
      afterMaxImport.body.accounts.find((a) => a.id === 'aa000003-0000-4000-8000-000000000003')
    ).toMatchObject({
      state: 'review',
      pending: 1,
    });

    // Act 5 — close the Poalim review (nothing was imported there).
    await closeSession(poalimId);

    // Assert 4 — both accounts now calm.
    const afterClose = await dashboard<DashboardResponse>();
    expect(
      afterClose.body.accounts.find((a) => a.id === 'aa000001-0000-4000-8000-000000000001')
    ).toMatchObject({
      state: 'fresh',
      pending: 0,
    });
    expect(
      afterClose.body.accounts.find((a) => a.id === 'aa000003-0000-4000-8000-000000000003')
    ).toMatchObject({
      state: 'fresh',
      pending: 0,
    });

    // Act 6 — advance the clock 3 days past the 2-day staleness threshold.
    vi.setSystemTime(Date.now() + 3 * 24 * 60 * 60 * 1000);

    // Assert 5 — both go stale.
    const afterAging = await dashboard<DashboardResponse>();
    expect(
      afterAging.body.accounts.find((a) => a.id === 'aa000001-0000-4000-8000-000000000001')
    ).toMatchObject({
      state: 'stale',
      lastSync: '3 days ago',
    });
    expect(
      afterAging.body.accounts.find((a) => a.id === 'aa000003-0000-4000-8000-000000000003')
    ).toMatchObject({
      state: 'stale',
      lastSync: '3 days ago',
    });
  });
});
