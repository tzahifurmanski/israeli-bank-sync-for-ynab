// @vitest-environment node
/**
 * Scenario L — a new charge listed BEFORE an already-imported one of the same amount is still
 * offered, and the imported one is not.
 *
 * Y is imported on the first sync. On the second sync the bank returns `[X, Y]`: X is a different,
 * new charge of the same amount a day later. Before exact import ids were reserved for every row
 * up front, X reached the date+amount tier first and took Y's cleared YNAB row; Y then ended
 * `new` (refused as a duplicate on import) and X, the real charge, was never offered.
 *
 * Same two mocked seams as every other scenario (`@/lib/project-root`, `@/lib/ynab`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { patchRow, importSession } from './harness/routes';
import { advanceMinutes } from './harness/clock';
import type { ImportRouteResponse } from '@sync/types';

const SESSION_1 = '2026-06-01T09-00-00_max_7101A';
const SESSION_2 = '2026-06-01T09-10-00_max_7101A';

describe('scenario L: fetch order must not decide which row owns an imported YNAB row', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('offers the new X and not the already-imported Y when the second fetch lists X first', async () => {
    const y = bankRow({ date: '2026-05-10', amount: -80, description: 'Y', identifier: '7001' });
    const x = bankRow({ date: '2026-05-11', amount: -80, description: 'X', identifier: '7002' });

    // Sync 1 — only Y exists; approve and import it.
    s.scraper.set('max', [y]);
    expect((await s.sync()).sessionIds).toEqual([SESSION_1]);
    await patchRow(SESSION_1, 'new-1', {
      categoryId: 'cat-groceries',
      categoryName: '🍎 Groceries',
      reviewStatus: 'approved',
    });
    expect((await importSession<ImportRouteResponse>(SESSION_1)).body).toMatchObject({
      created: 1,
      errors: [],
    });
    expect(s.ynab.created()[0]?.date).toBe('2026-05-10');

    // Sync 2 — the bank now returns X BEFORE Y.
    advanceMinutes(10);
    s.scraper.set('max', [x, y]);
    expect((await s.sync()).sessionIds).toEqual([SESSION_2]);
    const second = await s.readSession(SESSION_2);

    expect(second.newTransactions.map((r) => r.provider.identifier)).toEqual(['7002']);
    expect(second.pendingUpdates).toEqual([]);
    expect(second.stats).toMatchObject({ totalFetched: 2, matched: 1, pendingMatches: 0, new: 1 });
  });
});
