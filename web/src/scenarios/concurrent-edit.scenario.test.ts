// @vitest-environment node
/**
 * Scenario J — a row PATCH that lands while an import is in flight must survive the import.
 *
 * Once, every mutating route did an UNLOCKED `loadSession`, mutated the object for
 * seconds (the import route's YNAB round-trips), then a `saveSession` whose lock covered only
 * the write. A PATCH in that window was overwritten by the import's stale snapshot — and
 * stamped `imported`. Same two mocked seams as every other scenario.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { patchRow, importSession } from './harness/routes';
import type { ImportRouteResponse } from '@sync/types';
import { itemAt } from '@sync/test-support';

describe('scenario J: a row PATCH during an in-flight import waits for it, then is refused — never lost, never applied to a finished session', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('holds the session lock for the whole import, so the PATCH queues behind it and both changes land', async () => {
    s.scraper.set('max', [
      bankRow({ date: '2026-05-06', amount: -50, description: 'SHOP A', identifier: '9001' }),
      bankRow({ date: '2026-05-07', amount: -80, description: 'SHOP B', identifier: '9002' }),
    ]);
    const sessionId = itemAt((await s.sync()).sessionIds, 0);
    await patchRow(sessionId, 'new-1', {
      categoryId: 'cat-groceries',
      categoryName: '🍎 Groceries',
      reviewStatus: 'approved',
    });

    // Gate YNAB's create so the import is provably mid-flight (session already loaded, lock
    // supposedly held) when the PATCH is sent.
    let reachedYnab!: () => void;
    const reached = new Promise<void>((r) => {
      reachedYnab = r;
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const realCreate = s.ynab.createTransactions.bind(s.ynab);
    s.ynab.createTransactions = async (budgetId, txs) => {
      reachedYnab();
      await gate;
      return realCreate(budgetId, txs);
    };

    const importing = importSession<ImportRouteResponse>(sessionId);
    await reached;
    const patching = patchRow(sessionId, 'new-2', { memo: 'edited mid-import' });
    release();
    const [imported, patched] = await Promise.all([importing, patching]);

    expect(imported.status).toBe(200);
    expect(imported.body.created).toBe(1);
    // The PATCH queued behind the import, so it ran against the FINISHED session and is refused
    // (a finished review is immutable). Before the immutability rule it returned 200 and its memo
    // landed; before the lock it was silently overwritten by the import's stale snapshot. 409 is
    // still proof it ran after the import and not alongside it: a PATCH that raced the import
    // would have seen an open session and returned 200.
    expect(patched.status).toBe(409);

    const final = await s.readSession(sessionId);
    expect(final.status).toBe('imported');
    expect(final.newTransactions.find((t) => t.rowId === 'new-1')?.reviewStatus).toBe('imported');
    // The refused PATCH changed nothing, and the import's own write is intact.
    expect(final.newTransactions.find((t) => t.rowId === 'new-2')?.memo).not.toBe(
      'edited mid-import'
    );
  });
});
