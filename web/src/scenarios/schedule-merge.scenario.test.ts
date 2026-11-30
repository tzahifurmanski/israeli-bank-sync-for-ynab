// @vitest-environment node
/**
 * Scenario L (2026-09-30) — YNAB merges an import into a scheduled transaction. On a card
 * account: a −95 subscription charge posted 09-23 was imported, and YNAB auto-matched it to the
 * monthly scheduled occurrence dated 09-27. The visible row kept 09-27, gained
 * `matched_transaction_id`, and had NO import_id — so no tier recognized it and it came back as
 * `new` on every sync, while re-importing it only produced a `duplicate_import_id`. The
 * schedule-merge tier (`matchTransactions`, priority 5.5) is what makes the next sync `matched`.
 *
 * Same two mocked seams as the other scenarios (`@/lib/project-root`, `@/lib/ynab`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { advanceMinutes } from './harness/clock';
import { bulk, closeSession, importSession, patchRow } from './harness/routes';
import type { ImportRouteResponse } from '@sync/types';
import { itemAt } from '@sync/test-support';

describe('scenario L: an import YNAB merged into a scheduled transaction is matched, not re-offered', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('imports once, and the next sync matches the merged scheduled row 4 days away', async () => {
    // Arrange — the monthly scheduled occurrence (the 27th) and the bank charge (the 23rd).
    s.ynab.seed({
      id: 'sched-stream_2026-05-27',
      account_id: 'aa000001-0000-4000-8000-000000000001',
      date: '2026-05-27',
      amount: -95000,
      payee_name: 'שירות סטרימינג',
      cleared: 'uncleared',
      import_id: null,
    });
    s.scraper.set('max', [
      bankRow({
        date: '2026-05-23',
        amount: -95,
        description: 'שירות סטרימינג מנויים',
        identifier: '777',
      }),
    ]);

    // Act 1 — sync: 4 days from the schedule, no tier claims it yet → new.
    const first = await s.sync();
    const sessionId = itemAt(first.sessionIds, 0);
    expect((await s.readSession(sessionId)).stats).toMatchObject({ new: 1, matched: 0 });

    // Act 2 — categorize, approve, import.
    await patchRow(sessionId, 'new-1', {
      categoryId: 'cat-dining',
      categoryName: 'Going out/Dining Out',
    });
    await bulk(sessionId, 'approve-categorized');
    const imported = await importSession<ImportRouteResponse>(sessionId);
    expect(imported.body).toMatchObject({ created: 1, errors: [] });

    // Act 3 — YNAB merges the import into the scheduled occurrence.
    s.ynab.mergeIntoScheduled(itemAt(s.ynab.created(), 0).id, 'sched-stream_2026-05-27');

    // Act 4 — the next sync.
    advanceMinutes(10);
    const second = await s.sync();

    // Assert — matched against the merged row; nothing to review, nothing to re-import.
    const session2 = await s.readSession(itemAt(second.sessionIds, 0));
    expect(session2.stats).toEqual({
      totalFetched: 1,
      matched: 1,
      pendingMatches: 0,
      new: 0,
      skipped: 0,
    });
    expect(session2.newTransactions).toEqual([]);
    await closeSession(itemAt(second.sessionIds, 0));
  });
});
