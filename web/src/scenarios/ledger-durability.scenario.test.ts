// @vitest-environment node
/**
 * Scenario — a ledger the app cannot use is on disk when a sync, a review and an
 * import run. Before this change the import's capture read it as "no ledger" and wrote a
 * one-entry file over it, and the ignores it held were gone for good.
 *
 * What must hold, end to end through the real worker and the real routes:
 *   1. the sync still runs (a broken ledger never blocks one) and does not touch the file;
 *   2. the import moves the file aside, byte for byte, before it writes a new ledger;
 *   3. the new ledger holds the reconciliation the import just made.
 *
 * Same two mocked seams as the other scenarios (`@/lib/project-root`, `@/lib/ynab`).
 */
import path from 'node:path';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { makeScenario, cleanupScenario, type Scenario } from './harness/scenario-root';
import { bankRow } from './harness/fake-scraper';
import { patchRow, importSession, closeSession } from './harness/routes';
import { putUnreadable } from '@sync/test-support/store-files';
import type { CloseRouteResponse, ImportRouteResponse } from '@sync/types';

/** A real ledger after a hand edit went wrong: one ignore the owner wants kept, and a stray
 *  comma that makes the file invalid JSON. */
const HAND_EDITED_LEDGER = `{
  "schemaVersion": 3,
  "decisions": [],
  "ignored": [
    {
      "ynabAccountId": "aa000001-0000-4000-8000-000000000001",
      "providerKey": "9001|2026-04-02",
      "bankAmount": -42000,
      "at": "2026-04-03T08:00:00.000Z",
    }
  ]
}
`;

describe('scenario: a ledger that cannot be used survives a sync, a review and an import', () => {
  let s: Scenario;
  let ledgerFile: string;
  let backupsDir: string;

  beforeEach(async () => {
    s = await makeScenario(current);
    ledgerFile = path.join(s.dataDir, 'sync-decisions.json');
    backupsDir = path.join(s.dataDir, 'backups');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupScenario(s);
  });

  it('keeps the original file and starts a new ledger with the import’s reconciliation', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // Arrange — a pending YNAB row, its bank row, and the broken ledger already on disk.
    s.ynab.seed({
      id: 'pend-1',
      account_id: 'aa000001-0000-4000-8000-000000000001',
      date: '2026-05-20',
      amount: -187360,
      payee_name: 'פרטנר',
      category_id: 'cat-phone',
      category_name: 'Phone',
      cleared: 'uncleared',
      import_id: null,
    });
    s.scraper.set('max', [
      bankRow({ date: '2026-05-21', amount: -187.36, description: 'פרטנר', identifier: '2001' }),
    ]);
    await mkdir(s.dataDir, { recursive: true });
    await writeFile(ledgerFile, HAND_EDITED_LEDGER, 'utf-8');

    // Act 1 — the sync. It only reads the ledger.
    const synced = await s.sync();

    // Assert 1 — the sync ran, said the ledger was unreadable, and left the file alone.
    expect(synced.events.find((e) => e.type === 'account-done')).toMatchObject({
      fetched: 1,
      pending: 1,
    });
    expect(await readFile(ledgerFile, 'utf-8')).toBe(HAND_EDITED_LEDGER);
    expect(await readdir(s.dataDir)).not.toContain('backups');
    expect(error.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
      'sync-decisions.json'
    );

    // Act 2 — approve the row and import it. The import records a reconciliation.
    const sessionId = '2026-06-01T09-00-00_max_7101A';
    expect(await s.listSessionFiles()).toEqual([sessionId]);
    await patchRow(sessionId, 'upd-1', { reviewStatus: 'approved' });
    const imported = await importSession<ImportRouteResponse>(sessionId);

    // Assert 2 — the import itself succeeded.
    expect(imported.body).toMatchObject({ updated: 1, errors: [] });

    // Assert 3 — the original is in the backup directory, unchanged.
    const kept = await readdir(backupsDir);
    expect(kept).toHaveLength(1);
    const [setAside = ''] = kept;
    expect(setAside).toMatch(/^sync-decisions\.set-aside-.+\.json$/);
    expect(await readFile(path.join(backupsDir, setAside), 'utf-8')).toBe(HAND_EDITED_LEDGER);

    // Assert 4 — and a new ledger holds exactly what the import just reconciled.
    const ledger = JSON.parse(await readFile(ledgerFile, 'utf-8')) as {
      decisions: Array<{ ynabTransactionId: string }>;
      ignored?: unknown[];
    };
    expect(ledger.decisions.map((d) => d.ynabTransactionId)).toEqual(['pend-1']);
    expect(ledger.ignored).toBeUndefined();

    // Assert 5 — the owner was told where the original went: on the terminal, and in the
    // import's answer for the browser, by its path from the project root (DECISIONS #134).
    expect(error.mock.calls.map((call) => String(call[0])).join('\n')).toContain(setAside);
    expect(imported.body.storeNotices).toEqual([
      { store: 'ledger', kind: 'set-aside', keptPath: `data/backups/${setAside}` },
    ]);
    expect(JSON.stringify(imported.body)).not.toContain(s.root);
  });

  it('says so in the answer when the ledger is there and cannot be read (DECISIONS #134)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    s.ynab.seed({
      id: 'pend-1',
      account_id: 'aa000001-0000-4000-8000-000000000001',
      date: '2026-05-20',
      amount: -187360,
      payee_name: 'פרטנר',
      category_id: 'cat-phone',
      category_name: 'Phone',
      cleared: 'uncleared',
      import_id: null,
    });
    s.scraper.set('max', [
      bankRow({ date: '2026-05-21', amount: -187.36, description: 'פרטנר', identifier: '2001' }),
    ]);
    await s.sync();
    const sessionId = '2026-06-01T09-00-00_max_7101A';
    await patchRow(sessionId, 'upd-1', { reviewStatus: 'skipped' });
    // A ledger the server cannot read: every capture into it fails, and the file is kept.
    await putUnreadable(ledgerFile);

    const closed = await closeSession<CloseRouteResponse>(sessionId);

    expect(closed.status).toBe(200);
    expect(closed.body).toMatchObject({ status: 'closed', recorded: 0, captureFailed: true });
    expect(closed.body.storeNotices).toEqual([{ store: 'ledger', kind: 'capture-failed' }]);
    expect(JSON.stringify(closed.body)).not.toContain(s.root);
    expect(await readdir(s.dataDir)).not.toContain('backups');
  });
});
