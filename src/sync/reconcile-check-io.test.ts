import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  checkWindowStart,
  clampToOneWindow,
  readReconcileCheck,
  readReconcileRecord,
  writeReconcileCheck,
  writeReconcileRecord,
  isSafeAccountId,
  CHECKS_DIR,
  RECONCILED_DIR,
} from './reconcile-check-io.js';
import {
  RECONCILE_CHECK_SCHEMA_VERSION,
  type ReconcileCheck,
  type ReconcileRecord,
} from './reconcile-check.js';

const base = { jobStart: '2025-06-01', today: '2026-05-31' };

describe('checkWindowStart', () => {
  it('is the job start with neither date', () => {
    expect(checkWindowStart({ ...base, lastReconciledAt: null, newestReconciledDate: null })).toBe(
      '2025-06-01'
    );
  });

  it('is never later than today minus 30 days', () => {
    // 5 days ago − 7 = 05-19, clamped back to 05-01.
    expect(
      checkWindowStart({
        ...base,
        lastReconciledAt: '2026-05-26T09:00:00.000Z',
        newestReconciledDate: null,
      })
    ).toBe('2026-05-01');
  });

  it('is the latest reconciled date minus 7 days when that is old enough', () => {
    // 200 days ago: 2025-11-12 − 7.
    expect(
      checkWindowStart({
        ...base,
        lastReconciledAt: '2025-11-12T09:00:00.000Z',
        newestReconciledDate: null,
      })
    ).toBe('2025-11-05');
  });

  it('takes the later of the two dates', () => {
    expect(
      checkWindowStart({
        ...base,
        lastReconciledAt: '2025-11-12T09:00:00.000Z',
        newestReconciledDate: '2025-12-20',
      })
    ).toBe('2025-12-13');
  });

  it('is never earlier than the job start', () => {
    expect(
      checkWindowStart({
        ...base,
        lastReconciledAt: '2025-05-01T09:00:00.000Z',
        newestReconciledDate: '2025-05-10',
      })
    ).toBe('2025-06-01');
  });

  it('reads last_reconciled_at as an Israel date', () => {
    // 22:30Z on 11-12 is already 11-13 in Israel.
    expect(
      checkWindowStart({
        ...base,
        lastReconciledAt: '2025-11-12T22:30:00.000Z',
        newestReconciledDate: null,
      })
    ).toBe('2025-11-06');
  });
});

const check = (over: Partial<ReconcileCheck> = {}): ReconcileCheck => ({
  schemaVersion: RECONCILE_CHECK_SCHEMA_VERSION,
  ynabAccountId: 'acct-1',
  provider: 'max',
  checkedAt: '2026-05-31T12:00:00.000Z',
  window: { start: '2026-05-01', end: '2026-05-31' },
  basis: 'creditUsed',
  providerBalanceMilli: -5_000,
  balanceDate: null,
  ynabClearedAtCheck: -5_000,
  atSourceNotInYnab: [],
  clearedInYnabNotAtSource: [],
  pendingAtSource: [],
  completedAtSourceUnclearedInYnab: [],
  transfersNotChecked: 0,
  ...over,
});

describe('reconcile check files', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'checks-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('keeps its files under data/reconcile/checks', () => {
    expect(CHECKS_DIR).toEqual(['data', 'reconcile', 'checks']);
  });

  it('reads back what it wrote', async () => {
    await writeReconcileCheck(check(), path.join(dir, 'nested'));
    expect(await readReconcileCheck(path.join(dir, 'nested'), 'acct-1')).toEqual(check());
  });

  it('gives null for a missing file', async () => {
    expect(await readReconcileCheck(dir, 'nope')).toBeNull();
  });

  it('gives null for a file of another shape', async () => {
    await fs.writeFile(path.join(dir, 'acct-1.json'), JSON.stringify({ schemaVersion: 99 }));
    expect(await readReconcileCheck(dir, 'acct-1')).toBeNull();
  });

  it('gives null for a file that is not JSON', async () => {
    await fs.writeFile(path.join(dir, 'acct-1.json'), '{nope');
    expect(await readReconcileCheck(dir, 'acct-1')).toBeNull();
  });

  it('refuses an account id that would leave the directory', async () => {
    await expect(writeReconcileCheck(check({ ynabAccountId: '../x' }), dir)).rejects.toThrow();
    expect(await readReconcileCheck(dir, '../x')).toBeNull();
  });
});

describe('clampToOneWindow', () => {
  // 2026-05-31 noon UTC: Israel's date is the same day.
  const now = Date.UTC(2026, 4, 31, 9);

  it('moves an old start to the newest single window the cap allows', () => {
    expect(clampToOneWindow('2025-06-01', 4, now)).toBe('2026-02-01');
    expect(clampToOneWindow('2025-06-01', 6, now)).toBe('2025-12-01');
    expect(clampToOneWindow('2025-06-01', 12, now)).toBe('2025-06-01');
  });

  it('leaves a start inside that window as it is, and never moves one earlier', () => {
    expect(clampToOneWindow('2026-04-03', 4, now)).toBe('2026-04-03');
    expect(clampToOneWindow('2026-02-01', 4, now)).toBe('2026-02-01');
  });

  it('wins over the today minus 30 ceiling when a one-month cap is shorter than 30 days', () => {
    const july1 = Date.UTC(2026, 6, 1, 9);
    // The ceiling alone would give 2026-06-01 (30 days back); one window of a 1-month cap starts
    // 2026-06-02, and a start of 06-01 would be two windows.
    expect(
      checkWindowStart({
        jobStart: '2025-07-01',
        today: '2026-07-01',
        lastReconciledAt: '2026-06-28T09:00:00.000Z',
        newestReconciledDate: null,
      })
    ).toBe('2026-06-01');
    expect(clampToOneWindow('2026-06-01', 1, july1)).toBe('2026-06-02');
  });
});

describe('reconcile record files', () => {
  const record: ReconcileRecord = {
    schemaVersion: 1,
    ynabAccountId: 'acct-1',
    reconciledAt: '2026-12-12T10:00:00.000Z',
    clearedBalanceMilli: -5_000,
  };
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reconciled-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('keeps its files under data/reconcile/reconciled', () => {
    expect(RECONCILED_DIR).toEqual(['data', 'reconcile', 'reconciled']);
  });

  it('reads back what it wrote', async () => {
    await writeReconcileRecord(record, path.join(dir, 'nested'));
    expect(await readReconcileRecord(path.join(dir, 'nested'), 'acct-1')).toEqual(record);
  });

  it('gives null for a missing file, another schema or text that is not JSON', async () => {
    expect(await readReconcileRecord(dir, 'nope')).toBeNull();
    await fs.writeFile(path.join(dir, 'a.json'), JSON.stringify({ ...record, schemaVersion: 2 }));
    expect(await readReconcileRecord(dir, 'a')).toBeNull();
    await fs.writeFile(path.join(dir, 'b.json'), '{nope');
    expect(await readReconcileRecord(dir, 'b')).toBeNull();
  });

  it('refuses an account id that would leave the directory', async () => {
    await expect(writeReconcileRecord({ ...record, ynabAccountId: '../x' }, dir)).rejects.toThrow();
    expect(await readReconcileRecord(dir, '../x')).toBeNull();
  });

  it('names a record, not a check file, when a record id is refused', async () => {
    await expect(writeReconcileRecord({ ...record, ynabAccountId: '../x' }, dir)).rejects.toThrow(
      'invalid account id for a reconcile record'
    );
    await expect(writeReconcileCheck(check({ ynabAccountId: '../x' }), dir)).rejects.toThrow(
      'invalid account id for a check file'
    );
  });

  it('gives null for a file that holds another account than the one asked for', async () => {
    await fs.writeFile(path.join(dir, 'acct-2.json'), JSON.stringify(record));
    expect(await readReconcileRecord(dir, 'acct-2')).toBeNull();
    await writeReconcileRecord(record, dir);
    expect(await readReconcileRecord(dir, 'acct-1')).toEqual(record);
  });

  it('exposes the id rule as a predicate', () => {
    expect(isSafeAccountId('abc-123_x')).toBe(true);
    expect(isSafeAccountId('../x')).toBe(false);
    expect(isSafeAccountId('')).toBe(false);
  });
});
