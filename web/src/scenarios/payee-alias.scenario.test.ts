// @vitest-environment node
/**
 * Scenario C — a rename learned as a payee alias on
 * import auto-applies on the next sync, via the alias tier of
 * `resolveFromAliasAndHistory` (`src/sync/session-writer.ts`).
 *
 * Same two mocked seams as scenarios A/B (`@/lib/project-root`, `@/lib/ynab`);
 * everything else — matching, alias capture/lookup, session writing, the
 * PATCH/import routes — is production code.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { advanceMinutes } from './harness/clock';
import { SEED_SUPERPHARM_HISTORY } from './harness/fixtures';
import { patchRow, importSession } from './harness/routes';
import type { ImportRouteResponse } from '@sync/types';

const RAW_DESC = 'SPRPHRM HOLN 12';

describe('scenario C: rename → alias learned → auto-applied on the next sync', () => {
  let s: Scenario;

  beforeEach(async () => {
    s = await makeScenario(current);
  });

  afterEach(async () => {
    await cleanupScenario(s);
  });

  it('learns a non-substring payee rename as a persisted alias and auto-resolves it next sync', async () => {
    // Arrange — Super-Pharm history (so the alias tier's category lookup has an answer) + one
    // bank row whose description is not a substring of "Super-Pharm" (a non-substring rename).
    s.ynab.seed(SEED_SUPERPHARM_HISTORY);
    s.scraper.set('max', [
      bankRow({
        date: '2026-05-11',
        amount: -89.9,
        description: RAW_DESC,
        identifier: '3001',
      }),
    ]);

    // Act 1 — first sync: an unresolved payee, no learned alias yet.
    const first = await s.sync();
    const sessionId1 = '2026-06-01T09-00-00_max_7101A';

    // Assert 1.
    expect(first.sessionIds).toEqual([sessionId1]);
    const session1 = await s.readSession(sessionId1);
    expect(session1.newTransactions).toEqual([
      expect.objectContaining({
        rowId: 'new-1',
        payeeName: RAW_DESC,
        payeeAutoResolved: false,
        categoryId: null,
      }),
    ]);

    // Act 2 — rename the payee, categorize, approve, import.
    await patchRow(sessionId1, 'new-1', {
      payeeName: 'Super-Pharm',
      categoryId: 'cat-pharmacy',
      categoryName: '🩺 Medical',
      reviewStatus: 'approved',
    });
    const imported = await importSession<ImportRouteResponse>(sessionId1);

    // Assert 2 — the exact create payload (payee_name is the RENAMED value).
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
        date: '2026-05-11',
        amount: -89900,
        payee_name: 'Super-Pharm',
        cleared: 'cleared',
        approved: false,
        category_id: 'cat-pharmacy',
        import_id: 'ys:max:260511.3001.-89900',
      },
    ]);

    // Assert 3 — the alias file on disk: the live alias, and ONLY the live alias (the seed's
    // unrelated בי דראגסטורס alias is never copied into the live file).
    const aliases = await s.readJson<{ aliases: Record<string, string> }>(
      'config/payee-aliases.json'
    );
    expect(aliases).toEqual({ aliases: { [RAW_DESC]: 'Super-Pharm' } });

    // Act 3 — a second sync: the same rename (matched by import_id) plus a fresh occurrence.
    advanceMinutes(10);
    s.scraper.set('max', [
      bankRow({
        date: '2026-05-11',
        amount: -89.9,
        description: RAW_DESC,
        identifier: '3001',
      }),
      bankRow({
        date: '2026-05-25',
        amount: -33,
        description: RAW_DESC,
        identifier: '3002',
      }),
    ]);
    const second = await s.sync();
    const sessionId2 = '2026-06-01T09-10-00_max_7101A';

    // Assert 4 — the fresh occurrence auto-resolves via the learned alias.
    expect(second.sessionIds).toEqual([sessionId2]);
    const session2 = await s.readSession(sessionId2);
    expect(session2.stats).toEqual({
      totalFetched: 2,
      matched: 1,
      pendingMatches: 0,
      new: 1,
      skipped: 0,
    });
    expect(session2.newTransactions[0]?.provider.identifier).toBe('3002');
    expect(session2.newTransactions).toEqual([
      expect.objectContaining({
        rowId: 'new-1',
        payeeName: 'Super-Pharm',
        payeeAutoResolved: true,
        categoryId: 'cat-pharmacy',
        categoryName: '🩺 Medical',
        categorySuggestion: {
          categoryId: 'cat-pharmacy',
          categoryName: '🩺 Medical',
          source: 'payee_history',
          confidence: 'high',
          reason: 'Learned alias → "Super-Pharm"',
        },
      }),
    ]);
  });
});
