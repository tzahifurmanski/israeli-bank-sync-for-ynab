// @vitest-environment node
/**
 * A transaction deleted in YNAB no longer cycles new → duplicate → skipped on every sync.
 *
 * YNAB remembers an import id after its transaction is deleted. The next sync no longer sees the
 * transaction, so the bank row is offered as new; importing it, YNAB drops the create as a
 * duplicate import id. Before, the route marked the row skipped and recorded nothing, so every
 * later sync offered it again, with no explanation anywhere. Now that outcome is recorded in the
 * ledger as an ignore with its reason: the next sync holds the row under "Ignored", says why, and
 * Un-ignore still puts it back. The app never creates the row without its import id.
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
import { MAX_ACCOUNT } from './harness/run-sync';
import { patchRow, importSession, restoreIgnored } from './harness/routes';
import type { ImportRouteResponse } from '@sync/types';
import { itemAt } from '@sync/test-support';

async function approve(sessionId: string): Promise<void> {
  const res = await patchRow(sessionId, 'new-1', {
    categoryId: 'cat-groceries',
    categoryName: '🍎 Groceries',
    reviewStatus: 'approved',
  });
  expect(res.status).toBe(200);
}

describe('scenario: a transaction deleted in YNAB, then synced again', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
    s.scraper.set('max', [
      bankRow({ date: '2026-05-12', amount: -80, description: 'BOOK NOOK', identifier: '6001' }),
    ]);
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('records the refused import as an ignore with its reason, and the next sync holds the row there', async () => {
    // Arrange — import the row once, then delete it in YNAB.
    const first = await s.sync();
    await approve(itemAt(first.sessionIds, 0));
    expect(
      (await importSession<ImportRouteResponse>(itemAt(first.sessionIds, 0))).body.created
    ).toBe(1);
    const original = itemAt(s.ynab.created(), 0);
    await s.ynab.deleteTransaction('last-used', original.id);

    // Act 1 — the next sync no longer sees it, so the row is new again; importing it, YNAB
    // answers that the import id is a duplicate.
    advanceMinutes(10);
    const second = await s.sync();
    const sessionId2 = itemAt(second.sessionIds, 0);
    expect((await s.readSession(sessionId2)).stats).toMatchObject({ new: 1, matched: 0 });
    await approve(sessionId2);
    const imported = await importSession<ImportRouteResponse>(sessionId2);

    // Assert 1 — skipped, said so, and recorded with its reason. Nothing new was created.
    expect(imported.body).toMatchObject({ created: 0, errors: [], duplicateRowIds: ['new-1'] });
    const session2 = await s.readSession(sessionId2);
    expect(session2.newTransactions[0]).toMatchObject({
      reviewStatus: 'skipped',
      duplicateImportId: true,
    });
    expect(session2.status).toBe('imported');
    const ledger = await s.readJson<{ ignored: Array<Record<string, unknown>> }>(
      'data/sync-decisions.json'
    );
    expect(ledger.ignored).toHaveLength(1);
    const { at, ...entry } = itemAt(ledger.ignored, 0);
    expect(typeof at).toBe('string');
    expect(entry).toEqual({
      ynabAccountId: MAX_ACCOUNT.ynabAccountId,
      providerKey: '6001|2026-05-12',
      bankAmount: -80000,
      description: 'BOOK NOOK',
      reason: 'duplicate_import_id',
    });
    expect(s.ynab.created()).toHaveLength(1);

    // Act 2 — sync again.
    advanceMinutes(10);
    const third = await s.sync();
    const sessionId3 = itemAt(third.sessionIds, 0);

    // Assert 2 — not offered again: held under "Ignored", with the reason review explains.
    const session3 = await s.readSession(sessionId3);
    expect(session3.newTransactions).toEqual([]);
    expect(session3.stats).toMatchObject({ new: 0, ignored: 1 });
    expect(session3.ignoredRows?.map((r) => [r.side, r.row.provider.identifier, r.reason])).toEqual(
      [['new', '6001', 'duplicate_import_id']]
    );

    // Act 3 / Assert 3 — Un-ignore still puts it back into review.
    const restored = await restoreIgnored<{ rowId: string; side: string }>(sessionId3, 'new-1');
    expect(restored.body).toEqual({ rowId: 'new-1', side: 'new', inReview: true });
    const session3b = await s.readSession(sessionId3);
    expect(session3b.newTransactions.map((r) => [r.rowId, r.reviewStatus])).toEqual([
      ['new-1', 'pending'],
    ]);
    expect(
      (await s.readJson<{ ignored?: unknown }>('data/sync-decisions.json')).ignored
    ).toBeUndefined();
  });

  it('an un-ignored deleted row whose import gets no answer is not reported created on the retry', async () => {
    // Arrange — import, delete in YNAB, sync, refused import (ignored), sync, Un-ignore, approve.
    const first = await s.sync();
    await approve(itemAt(first.sessionIds, 0));
    await importSession(itemAt(first.sessionIds, 0));
    const original = itemAt(s.ynab.created(), 0);
    await s.ynab.deleteTransaction('last-used', original.id);
    advanceMinutes(10);
    const second = await s.sync();
    await approve(itemAt(second.sessionIds, 0));
    await importSession(itemAt(second.sessionIds, 0));
    advanceMinutes(10);
    const third = await s.sync();
    const sessionId = itemAt(third.sessionIds, 0);
    await restoreIgnored(sessionId, 'new-1');
    await approve(sessionId);

    // Act — YNAB refuses the create as a duplicate again, but the answer is lost; then retry.
    s.ynab.failNextCreate('after-commit');
    const lost = await importSession<ImportRouteResponse>(sessionId);
    expect(lost.body.errors.map((e) => e.rowId)).toEqual(['batch-create']);
    const retry = await importSession<ImportRouteResponse>(sessionId);

    // Assert — YNAB holds no live copy, so the duplicate answer proves nothing: the row is the
    // deleted-in-YNAB case again, skipped and recorded with its reason, never "created".
    expect(retry.body).toMatchObject({ created: 0, errors: [], duplicateRowIds: ['new-1'] });
    const session = await s.readSession(sessionId);
    expect(session.newTransactions[0]).toMatchObject({
      reviewStatus: 'skipped',
      duplicateImportId: true,
    });
    expect(session.newTransactions[0]).not.toHaveProperty('createOutcomeUnknown');
    const live = s.ynab.created().filter((t) => s.ynab.byId(t.id)?.deleted === false);
    expect(live).toEqual([]);
    const ledger = await s.readJson<{ ignored: Array<{ reason?: string }> }>(
      'data/sync-decisions.json'
    );
    expect(ledger.ignored.map((e) => e.reason)).toEqual(['duplicate_import_id']);

    // …and the next sync holds it under "Ignored", as before.
    advanceMinutes(10);
    const fourth = await s.sync();
    const next = await s.readSession(itemAt(fourth.sessionIds, 0));
    expect(next.stats).toMatchObject({ new: 0, ignored: 1 });
  });
});
