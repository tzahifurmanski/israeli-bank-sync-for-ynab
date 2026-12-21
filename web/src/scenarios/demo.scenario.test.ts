// @vitest-environment node
/**
 * The demo's whole flow (DECISIONS #129): the demo root and config the launcher writes, the
 * demo bank, the demo budget in the shared YNAB model, the REAL worker orchestrator, the REAL
 * session files and the REAL review and import routes. Sync all → review (accept a split,
 * categorise, ignore, bulk approve) → import → the dashboard is calm → a second sync finds
 * nothing new, because every row now matches by import id or the ledger.
 *
 * As in every scenario, only `@/lib/project-root` (→ the demo root) and `@/lib/ynab` (→ the
 * model) are mocked; over HTTP the stand-in serves this same model (`src/ci/demo-network.test.ts`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const current = vi.hoisted((): { root: string; ynab: unknown } => ({ root: '', ynab: null }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));
vi.mock('@/lib/ynab', () => ({ getYnabClient: () => current.ynab }));

import { addDaysYmd, israelYmd } from '@sync/calendar';
import { demoCredentialBundle } from '@sync/demo-mode';
import type { JobSpec } from '@sync/sync-events';
import type { SyncSession } from '@sync/types';
import { createDemoRoot, demoAccountsConfig } from '../../../src/demo/demo-root';
import { createDemoYnabModel } from '../../../src/demo/demo-ynab';
import { DemoBank } from '../../../src/demo/demo-bank';
import type { YnabModel } from '../../../src/demo/ynab-model';
import { pinClock, unpinClock, advanceMinutes } from './harness/clock';
import { runSync } from './harness/run-sync';
import { bulk, dashboard, importSession, listSessions, patchRow } from './harness/routes';

describe('the demo, end to end through the real routes', () => {
  let parent: string;
  let root: string;
  let ynab: YnabModel;
  let bank: DemoBank;

  const spec = (): JobSpec => {
    const today = israelYmd(Date.now());
    return {
      budgetId: 'last-used',
      sessionsDir: path.join(root, 'data', 'sessions'),
      historySinceDate: addDaysYmd(today, -540),
      staggerMs: 6000,
      showBrowser: false,
      accounts: demoAccountsConfig().mappings.map((m) => ({
        ynabAccountId: m.ynabAccountId ?? '',
        ynabAccountName: m.ynabAccountName ?? '',
        provider: m.provider ?? '',
        ...(m.itemName ? { itemName: m.itemName } : {}),
        ...(m.providerAccountNumber ? { providerAccountNumber: m.providerAccountNumber } : {}),
        startDate: addDaysYmd(today, -30),
      })),
      credentials: {
        ynabAccessToken: demoCredentialBundle().ynab.accessToken,
        banks: {},
      },
    };
  };
  const sync = () =>
    runSync({ configDir: path.join(root, 'config'), dataDir: path.join(root, 'data') }, spec(), {
      scraper: bank,
      ynab,
    });
  const readSession = (id: string): SyncSession =>
    JSON.parse(
      fs.readFileSync(path.join(root, 'data', 'sessions', `${id}.json`), 'utf8')
    ) as SyncSession;

  beforeEach(async () => {
    pinClock();
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-scenario-'));
    root = await createDemoRoot({
      checkoutRoot: process.cwd(),
      ynabBaseUrl: 'http://127.0.0.1:9',
      parent,
    });
    ynab = createDemoYnabModel(israelYmd(Date.now()));
    bank = new DemoBank({ now: () => Date.now(), sleep: () => Promise.resolve() });
    current.root = root;
    current.ynab = ynab;
  });

  afterEach(() => {
    unpinClock();
    fs.rmSync(parent, { recursive: true, force: true });
  });

  it('syncs, reviews, imports, and a re-sync finds nothing new', async () => {
    // ── Sync all ──
    const first = await sync();
    const done = first.events.filter((e) => e.type === 'account-done');
    expect(done).toHaveLength(8);
    expect(first.sessionIds).toHaveLength(8);
    const fresh = done.reduce((n, e) => n + (e.neu ?? 0) + (e.pending ?? 0), 0);
    expect(fresh).toBe(22); // 20 new rows and 2 pending updates

    const board = await dashboard<{ accounts: Array<{ state: string; pending: number }> }>();
    // The bank account and five cards have rows to review; the two bill cards (every
    // row already in the budget) have nothing to review.
    expect(board.body.accounts.filter((a) => a.state === 'review')).toHaveLength(6);
    expect(board.body.accounts.filter((a) => a.state === 'fresh')).toHaveLength(2);

    // ── Review ──
    for (const id of first.sessionIds) {
      const session = readSession(id);
      for (const row of session.newTransactions) {
        const description = row.provider.description;
        if (row.splitSuggestion) {
          // Accept the suggested split: the home store's usual household/groceries shape.
          const res = await patchRow(id, row.rowId, {
            splitLines: row.splitSuggestion.lines,
            reviewStatus: 'approved',
          });
          expect(res.status).toBe(200);
        } else if (description.startsWith('צעצועי ירח')) {
          const res = await patchRow(id, row.rowId, {
            categoryId: 'cat-kids',
            categoryName: '🎲 Kids & Toys',
            reviewStatus: 'approved',
          });
          expect(res.status).toBe(200);
        } else if (description === 'מעסיק - החזר מקדמה') {
          // Ignore it: never offered again.
          expect((await patchRow(id, row.rowId, { reviewStatus: 'skipped' })).status).toBe(200);
        }
      }
      expect((await bulk(id, 'approve-categorized')).status).toBe(200);
    }

    // ── Import ──
    const results = [];
    for (const id of first.sessionIds) {
      const res = await importSession<{ created: number; updated: number; errors: unknown[] }>(id);
      expect(res.status).toBe(200);
      expect(res.body.errors).toEqual([]);
      results.push(res.body);
    }
    expect(results.reduce((n, r) => n + r.created, 0)).toBe(19); // 20 new, 1 ignored
    expect(results.reduce((n, r) => n + r.updated, 0)).toBe(2);
    // What reached the stand-in's budget: a split, two transfers, the rest by category.
    const created = ynab.created();
    expect(created.filter((t) => t.subtransactions.length === 2)).toHaveLength(1);
    expect(created.filter((t) => t.transfer_account_id !== null)).toHaveLength(2);
    expect(created.every((t) => t.import_id?.startsWith('ys:'))).toBe(true);
    expect(created.every((t) => t.cleared === 'cleared' && t.approved === false)).toBe(true);
    expect(ynab.byId('pending-power')).toMatchObject({ amount: -312450 });

    // ── Calm dashboard ──
    const after = await dashboard<{ accounts: Array<{ state: string }> }>();
    expect(after.body.accounts.map((a) => a.state)).toEqual(Array(8).fill('fresh'));
    const sessions = await listSessions();
    expect(sessions.body.every((s) => s.status === 'imported')).toBe(true);

    // ── Re-sync: everything matches ──
    advanceMinutes(5);
    const second = await sync();
    const again = second.events.filter((e) => e.type === 'account-done');
    expect(again.map((e) => [e.neu, e.pending])).toEqual(Array(8).fill([0, 0]));
    // The ignored row is held out of review, listed as ignored.
    const checking = second.sessionIds
      .map(readSession)
      .find((s) => s.ynabAccountName === 'Checking (OZ)');
    expect(checking?.ignoredRows?.map((r) => r.row.provider.description)).toEqual([
      'מעסיק - החזר מקדמה',
    ]);
  });
});
