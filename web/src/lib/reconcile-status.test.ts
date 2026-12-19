// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { itemAt, reconcileCheck } from '@sync/test-support';
import { CHECKS_DIR, RECONCILED_DIR, writeReconcileRecord } from '@sync/reconcile-check-io';
import type { ReconcileRecord } from '@sync/reconcile-check';
import type { SyncAccountMapping } from './accounts-config';

const mocks = vi.hoisted(() => ({ root: { dir: '' } }));
vi.mock('./project-root', () => ({ getProjectRoot: () => mocks.root.dir }));
vi.mock('./ynab', () => ({ getYnabClient: () => ({}) }));

import { buildReconcileView } from './reconcile-status';

const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const mapping: SyncAccountMapping = {
  ynabAccountId: 'acct-1',
  ynabAccountName: 'Max - 7101',
  provider: 'max',
};
const record: ReconcileRecord = {
  schemaVersion: 1,
  ynabAccountId: 'acct-1',
  reconciledAt: '2026-12-19T11:30:00.000Z',
  clearedBalanceMilli: -5_000,
};

const view = (cleared = -5_000) =>
  buildReconcileView({
    loadAccounts: () => Promise.resolve({ ok: true, mappings: [mapping] }),
    getYnabAccounts: () => Promise.resolve([{ id: 'acct-1', cleared_balance: cleared }]),
    now: () => NOW,
  });

beforeEach(() => {
  mocks.root.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-status-'));
});
afterEach(() => {
  fs.rmSync(mocks.root.dir, { recursive: true, force: true });
});

function writeCheck(checkedAt: string): void {
  const dir = path.join(mocks.root.dir, ...CHECKS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'acct-1.json'),
    JSON.stringify(reconcileCheck({ ynabAccountId: 'acct-1', checkedAt }))
  );
}

describe('buildReconcileView with a reconcile record', () => {
  it('says reconciled, with the record time, while the record is newer than the check', async () => {
    writeCheck('2026-12-19T11:00:00.000Z');
    await writeReconcileRecord(record, path.join(mocks.root.dir, ...RECONCILED_DIR));

    const views = await view();

    expect(itemAt(views, 0)).toMatchObject({
      state: 'reconciled',
      differenceMilli: 0,
      reconciledAt: record.reconciledAt,
    });
  });

  it('says reconciled even when the check has gone stale', async () => {
    writeCheck('2026-12-18T01:00:00.000Z');
    await writeReconcileRecord(record, path.join(mocks.root.dir, ...RECONCILED_DIR));

    expect(itemAt(await view(), 0).state).toBe('reconciled');
  });

  it('falls back to the check when YNAB moved or a newer check exists, still naming the record time', async () => {
    writeCheck('2026-12-19T11:45:00.000Z');
    await writeReconcileRecord(record, path.join(mocks.root.dir, ...RECONCILED_DIR));

    expect(itemAt(await view(), 0)).toMatchObject({
      state: 'matches',
      reconciledAt: record.reconciledAt,
    });
    writeCheck('2026-12-19T11:00:00.000Z');
    expect(itemAt(await view(-4_000), 0).state).toBe('mismatch');
  });

  it('has reconciledAt null with no record', async () => {
    writeCheck('2026-12-19T11:00:00.000Z');

    expect(itemAt(await view(), 0)).toMatchObject({ state: 'matches', reconciledAt: null });
  });
});
