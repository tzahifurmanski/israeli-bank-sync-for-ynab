import { jest } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  billCheckStart,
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
import { type ReconcileCheck, type ReconcileRecord } from './reconcile-check.js';
import { configureLogFile, flushLogFile } from './log-file.js';
import { LOG_FILE_NAME } from './log-path.js';
import { logRecordsOf, reconcileCheck } from './test-support/index.js';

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

const check = (over: Partial<ReconcileCheck> = {}): ReconcileCheck => reconcileCheck(over);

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

  it('reads back a bill check with its bill fields', async () => {
    const billCheck = check({
      basis: 'bill',
      providerBalanceMilli: -100_000,
      bill: { billingDate: '2026-12-10', amountMilli: 100_000, upToMilli: -100_000 },
      billCandidates: [
        {
          billingDate: '2026-12-10',
          amountMilli: 100_000,
          upToMilli: -100_000,
          pendingPaymentsMilli: 0,
        },
      ],
      paymentsToClear: [
        { id: 'y-pay', date: '2026-12-09', amountMilli: 5_000, payee: 'Transfer : Bank' },
      ],
      reconcileIds: [{ id: 'y-a', amountMilli: -100_000 }],
      laterBillReconciledIds: ['y-r'],
      laterBillCleared: 2,
      paymentsNotCleared: 1,
    });
    await writeReconcileCheck(billCheck, dir);
    expect(await readReconcileCheck(dir, 'acct-1')).toEqual(billCheck);
  });

  it('reads a version 2 file written before paymentsToClear as having none', async () => {
    const {
      paymentsToClear: _none,
      billCandidates: _candidates,
      ...rest
    } = check({ basis: 'bill', providerBalanceMilli: -100_000 });
    const old = {
      ...rest,
      billCandidates: [{ billingDate: '2026-12-10', amountMilli: 100_000, upToMilli: -100_000 }],
    };
    await fs.writeFile(path.join(dir, 'acct-1.json'), JSON.stringify(old));

    expect(await readReconcileCheck(dir, 'acct-1')).toEqual(
      check({
        basis: 'bill',
        providerBalanceMilli: -100_000,
        billCandidates: [
          {
            billingDate: '2026-12-10',
            amountMilli: 100_000,
            upToMilli: -100_000,
            pendingPaymentsMilli: 0,
          },
        ],
        paymentsToClear: [],
      })
    );
  });

  describe('a version 1 file', () => {
    const v1 = (basis: string): Record<string, unknown> => {
      const {
        bill: _bill,
        billCandidates: _candidates,
        reconcileIds: _ids,
        laterBillReconciledIds: _later,
        laterBillCleared: _cleared,
        paymentsNotCleared: _payments,
        paymentsToClear: _toClear,
        ...rest
      } = check();
      return { ...rest, schemaVersion: 1, basis };
    };
    const readV1 = async (basis: string): Promise<ReconcileCheck | null> => {
      await fs.writeFile(path.join(dir, 'acct-1.json'), JSON.stringify(v1(basis)));
      return readReconcileCheck(dir, 'acct-1');
    };

    it.each(['bankBalance', 'creditUsed'])(
      'upgrades a %s check with the empty bill fields',
      async (basis) => {
        expect(await readV1(basis)).toEqual(check({ basis: basis as ReconcileCheck['basis'] }));
      }
    );

    it.each(['cardList', 'nextCharge', 'bill', 'guess'])(
      'refuses a %s check: it is no check, never upgraded',
      async (basis) => {
        expect(await readV1(basis)).toBeNull();
      }
    );

    it('refuses one that is otherwise malformed', async () => {
      await fs.writeFile(
        path.join(dir, 'acct-1.json'),
        JSON.stringify({ ...v1('bankBalance'), transfersNotChecked: 'x' })
      );
      expect(await readReconcileCheck(dir, 'acct-1')).toBeNull();
    });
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

describe('what the log says of a file that cannot be used (DECISIONS #174)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reconcile-log-'));
    configureLogFile({ dir: path.join(dir, 'logs') });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => {
    await flushLogFile();
    configureLogFile(null);
    jest.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const logText = async (): Promise<string> => {
    await flushLogFile();
    return fs.readFile(path.join(dir, 'logs', LOG_FILE_NAME), 'utf8').catch(() => '');
  };
  const save = (id: string, text: string): Promise<void> =>
    fs.writeFile(path.join(dir, `${id}.json`), text);

  it('names the account, the file and what is wrong, never what it holds', async () => {
    await fs.mkdir(path.join(dir, 'folder.json')); // reading it fails, and it is not missing
    await save('broken', '{"payee": Corner Shop');
    await save('newer', JSON.stringify({ schemaVersion: 99, payee: 'Corner Shop' }));

    for (const read of [readReconcileCheck, readReconcileRecord]) {
      for (const id of ['folder', 'broken', 'newer']) expect(await read(dir, id)).toBeNull();
    }

    const text = await logText();
    expect(text).not.toMatch(/Corner|payee/);
    const seen = logRecordsOf(text).map((r) => [r.event, r.accountId, r.attrs, r.error?.code]);
    expect(seen).toEqual(
      ['check', 'record'].flatMap((file) =>
        [
          ['folder', 'unreadable'],
          ['broken', 'notJson'],
          ['newer', 'otherShape'],
        ].map(([id, problem]) => [
          'reconcile.file_unusable',
          id,
          { file, problem },
          'RECONCILE_FILE_UNUSABLE',
        ])
      )
    );
  });

  it('says nothing of a file that is not there, or of a check of the first version', async () => {
    await save('old', JSON.stringify({ schemaVersion: 1, basis: 'cardList' }));
    expect(await readReconcileCheck(dir, 'old')).toBeNull();
    expect(await readReconcileCheck(dir, 'none')).toBeNull();
    expect(await readReconcileRecord(dir, 'none')).toBeNull();
    expect(await logText()).toBe('');
  });

  it('logs a check of the first version that is damaged, not outdated', async () => {
    await save('old', JSON.stringify({ schemaVersion: 1, basis: 'bankBalance' }));
    expect(await readReconcileCheck(dir, 'old')).toBeNull();
    expect(await logText()).toContain('"problem":"otherShape"');
  });
});

describe('billCheckStart', () => {
  it('is the first day of the previous month', () => {
    expect(billCheckStart('2026-12-21')).toBe('2026-11-01');
    expect(billCheckStart('2026-12-01')).toBe('2026-11-01');
  });

  it('crosses a year boundary', () => {
    expect(billCheckStart('2027-01-05')).toBe('2026-12-01');
  });
});
