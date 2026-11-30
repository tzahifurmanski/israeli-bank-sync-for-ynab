// @vitest-environment node
/**
 * Scenario E (rewritten 2026-09-30 for Skip = Ignore) — closing a review
 * with a SKIPPED pending row and an UNTRIAGED new row ends the review (`status: 'closed'`) and the
 * two rows part ways on the next sync: the untriaged one is offered again ("not now"), the skipped
 * one is IGNORED — held in the session's `ignoredRows`, not offered, never silently gone — until
 * the user un-ignores it, after which the sync after that offers it again.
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
import { bulk, closeSession, importSession, restoreIgnored } from './harness/routes';
import { itemAt } from '@sync/test-support';

describe('scenario E: close with a skipped row + an untriaged row → the untriaged one returns, the skipped one is ignored', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('ignores the skipped row, re-offers the untriaged one, and un-ignore brings the skipped one back', async () => {
    // Arrange — a pending YNAB row (will be skipped) and a bank-only row (left untriaged).
    s.ynab.seed({
      id: 'pend-2',
      account_id: 'aa000001-0000-4000-8000-000000000001',
      date: '2026-05-18',
      amount: -64000,
      payee_name: 'פרטנר',
      category_id: 'cat-phone',
      category_name: 'Phone',
      cleared: 'uncleared',
      import_id: null,
    });
    s.scraper.set('max', [
      bankRow({ date: '2026-05-18', amount: -64, description: 'פרטנר', identifier: '5001' }),
      bankRow({ date: '2026-05-19', amount: -15, description: 'PAYBOX', identifier: '5002' }),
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

    // Act 2 — skip the pending row; leave the new row untriaged.
    const skipped = await bulk<{ updated: number }>(sessionId, 'skip-selected', ['upd-1']);
    expect(skipped.body).toEqual({ updated: 1 });

    // Act 3 — close the review.
    const closed = await closeSession<{ status: string; recorded: number; captureFailed: boolean }>(
      sessionId
    );

    // Assert 2 — closed; the skip is recorded as ONE ignore, no reconciliation.
    expect(closed.status).toBe(200);
    expect(closed.body).toEqual({ status: 'closed', recorded: 1, captureFailed: false });
    const closedSession = await s.readSession(sessionId);
    expect(closedSession.status).toBe('closed');
    expect(closedSession.pendingUpdates[0]?.reviewStatus).toBe('skipped');
    expect(closedSession.newTransactions[0]?.reviewStatus).toBe('pending');
    const ledger = await s.readJson<{
      decisions: unknown[];
      ignored: Array<Record<string, unknown>>;
    }>('data/sync-decisions.json');
    expect(ledger.decisions).toEqual([]);
    expect(ledger.ignored).toHaveLength(1);
    const { at, ...ignore } = itemAt(ledger.ignored, 0);
    expect(typeof at).toBe('string');
    expect(ignore).toEqual({
      ynabAccountId: 'aa000001-0000-4000-8000-000000000001',
      providerKey: '5001|2026-05-18',
      bankAmount: -64000,
      ynabTransactionId: 'pend-2',
      description: 'פרטנר',
    });

    // Act 4 / Assert 3 — closing again is idempotent; importing a closed session 409s.
    const closedAgain = await closeSession<{
      status: string;
      recorded: number;
      captureFailed: boolean;
      alreadyDone?: boolean;
    }>(sessionId);
    expect(closedAgain.body).toMatchObject({ status: 'closed', alreadyDone: true });
    const reimport = await importSession<{ error: string }>(sessionId);
    expect(reimport.status).toBe(409);

    // Act 5 — a second sync re-fetches the same two bank rows.
    advanceMinutes(10);
    const second = await s.sync();
    const sessionId2 = '2026-06-01T09-10-00_max_7101A';

    // Assert 4 — the untriaged row is offered again; the skipped one is held as ignored.
    expect(second.sessionIds).toEqual([sessionId2]);
    const session2 = await s.readSession(sessionId2);
    expect(session2.stats).toEqual({
      totalFetched: 2,
      matched: 0,
      pendingMatches: 0,
      new: 1,
      skipped: 0,
      ignored: 1,
    });
    expect(session2.pendingUpdates).toEqual([]);
    expect(session2.newTransactions[0]?.provider.identifier).toBe('5002');
    expect(session2.ignoredRows?.map((r) => [r.side, r.row.rowId])).toEqual([['pending', 'upd-1']]);

    // Act 6 — un-ignore it.
    const restored = await restoreIgnored<{ rowId: string; side: string }>(sessionId2, 'upd-1');

    // Assert 5 — back in review as pending, gone from the ledger.
    expect(restored.status).toBe(200);
    expect(restored.body).toEqual({ rowId: 'upd-1', side: 'pending', inReview: true });
    const session2b = await s.readSession(sessionId2);
    expect(session2b.pendingUpdates.map((r) => [r.rowId, r.reviewStatus])).toEqual([
      ['upd-1', 'pending'],
    ]);
    expect(session2b.ignoredRows).toEqual([]);
    expect(session2b.stats).toMatchObject({ pendingMatches: 1, ignored: 0 });
    expect(
      (await s.readJson<{ ignored?: unknown }>('data/sync-decisions.json')).ignored
    ).toBeUndefined();

    // Act 6b — a repeat close of the FIRST session (a retried Finish review, a direct call). Its
    // capture went through at Act 3 and is recorded on it, so it is not run again: re-running it
    // would put back the ignore Act 6 just released (DECISIONS #134).
    expect((await s.readSession(sessionId)).ledgerCaptured).toBe(true);
    const closedOnceMore = await closeSession<{ recorded: number }>(sessionId);
    expect(closedOnceMore.body).toMatchObject({ recorded: 0, alreadyDone: true });
    expect(
      (await s.readJson<{ ignored?: unknown }>('data/sync-decisions.json')).ignored
    ).toBeUndefined();

    // Act 7 — finish WITHOUT touching anything, then sync again: both rows come back.
    await closeSession(sessionId2);
    advanceMinutes(10);
    const third = await s.sync();
    const session3 = await s.readSession(itemAt(third.sessionIds, 0));
    expect(session3.stats).toEqual({
      totalFetched: 2,
      matched: 0,
      pendingMatches: 1,
      new: 1,
      skipped: 0,
    });
    expect(session3.pendingUpdates[0]?.ynabTransaction.id).toBe('pend-2');
  });
});
