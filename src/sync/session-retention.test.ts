import { describe, expect, it } from '@jest/globals';
import {
  KEEP_LATEST_FINISHED_PER_ACCOUNT,
  SESSION_RETENTION_ENV,
  SUGGESTED_SESSION_RETENTION_DAYS,
  finishedAtMs,
  isPastRetention,
  parseRetentionDays,
  pruneCandidates,
  retentionCandidates,
} from './session-retention.js';
import { sessionSummary } from './test-support/index.js';
import type { SyncSessionStatus } from './types.js';

const DAY = 24 * 60 * 60 * 1000;

describe('parseRetentionDays', () => {
  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['blank', '   '],
    ['zero', '0'],
  ])('is off when %s: nothing is ever removed, and nothing is said', (_name, raw) => {
    expect(parseRetentionDays(raw)).toEqual({ days: null });
  });

  it('suggests 90 days in the docs and the warning, but never applies it unasked', () => {
    expect(SUGGESTED_SESSION_RETENTION_DAYS).toBe(90);
    expect(parseRetentionDays('ninety').warning).toContain('90');
  });

  it.each([
    ['1', 1],
    ['30', 30],
    [' 45 ', 45],
    ['36500', 36500],
  ])('reads %j as that many days', (raw, days) => {
    expect(parseRetentionDays(raw)).toEqual({ days });
  });

  it.each([['-1'], ['abc'], ['1.5'], ['1e3'], ['0x10'], ['30 days'], ['36501'], ['99999999999']])(
    'refuses %j: removes nothing, and says why naming the variable',
    (raw) => {
      const setting = parseRetentionDays(raw);
      expect(setting.days).toBeNull();
      expect(setting.warning).toContain(SESSION_RETENTION_ENV);
      expect(setting.warning).toContain('no session is removed');
    }
  );
});

describe('isPastRetention and finishedAtMs', () => {
  const now = Date.parse('2026-11-27T12:00:00.000Z');

  it('is past only once the whole window has gone by', () => {
    expect(isPastRetention(now - 90 * DAY, now, 90)).toBe(true);
    expect(isPastRetention(now - 90 * DAY + 1, now, 90)).toBe(false);
    expect(isPastRetention(now + DAY, now, 1)).toBe(false); // a finish time in the future
  });

  it('takes the recorded finish time, else the file time', () => {
    expect(finishedAtMs({ finishedAt: '2026-08-01T00:00:00.000Z' }, now)).toBe(
      Date.parse('2026-08-01T00:00:00.000Z')
    );
    expect(finishedAtMs({}, 123)).toBe(123);
    expect(finishedAtMs({ finishedAt: 'not a time' }, 456)).toBe(456);
  });
});

describe('pruneCandidates', () => {
  let n = 0;
  const at = (day: number): string => new Date(Date.UTC(2026, 0, day)).toISOString();
  const s = (account: string, day: number, status: SyncSessionStatus, name?: string) =>
    sessionSummary({
      id: name ?? `s${++n}`,
      ynabAccountId: account,
      ynabAccountName: `Max - ${account}`,
      createdAt: at(day),
      status,
    });
  const ids = (list: ReturnType<typeof s>[]): string[] => list.map((x) => x.id).sort();

  it('offers only finished sessions: an open one is never removed, however old', () => {
    const list = [
      s('a', 1, 'pending_review', 'open-old'),
      s('a', 2, 'partially_imported', 'partial-old'),
      ...[3, 4, 5, 6].map((d) => s('a', d, 'imported')),
      s('a', 9, 'pending_review', 'open-new'),
    ];
    const out = ids(pruneCandidates(list));
    expect(out).not.toContain('open-old');
    expect(out).not.toContain('partial-old');
    expect(out).toHaveLength(1); // 4 finished, the newest 3 kept
  });

  it('never offers the newest session of an account, even when it is finished', () => {
    const list = [s('a', 10, 'closed', 'newest'), s('a', 1, 'imported', 'old')];
    expect(ids(pruneCandidates(list, 0))).toEqual(['old']);
  });

  it(`keeps the latest ${KEEP_LATEST_FINISHED_PER_ACCOUNT} finished sessions of each account`, () => {
    expect(KEEP_LATEST_FINISHED_PER_ACCOUNT).toBe(3);
    const list = [
      ...[1, 2, 3, 4, 5].map((d) => s('a', d, 'imported', `a${d}`)),
      ...[1, 2].map((d) => s('b', d, 'closed', `b${d}`)),
      s('a', 6, 'pending_review', 'a-open'),
    ];
    // a: 5 finished, newest three (a3, a4, a5) kept; b: two finished, both kept.
    expect(ids(pruneCandidates(list))).toEqual(['a1', 'a2']);
  });

  it('leaves superseded sessions with no imported row out of the kept-three ranking', () => {
    const list = [
      s('a', 1, 'imported', 'imp-1'),
      s('a', 2, 'imported', 'imp-2'),
      s('a', 3, 'imported', 'imp-3'),
      { ...s('a', 4, 'closed', 'sup-no-import-1'), superseded: true },
      { ...s('a', 5, 'closed', 'sup-with-import'), superseded: true, hasImportedRows: true },
      { ...s('a', 6, 'closed', 'sup-no-import-2'), superseded: true },
      s('a', 7, 'pending_review', 'a-open'),
    ];
    // Kept 3 real finished sessions: sup-with-import, imp-3, imp-2.
    // imp-1 and the two un-imported superseded sessions are candidates.
    expect(ids(pruneCandidates(list))).toEqual(['imp-1', 'sup-no-import-1', 'sup-no-import-2']);
  });

  it('never offers a session with no account id: it cannot tell which account it belongs to', () => {
    // Five finished, old, id-less sessions of one name: were they grouped as one account, the
    // three-newest rule would still offer two of them.
    const list = [1, 2, 3, 4, 5].map((d) =>
      sessionSummary({
        id: `legacy-${d}`,
        ynabAccountId: '',
        ynabAccountName: 'Max - 7101',
        createdAt: at(d),
        status: 'imported',
      })
    );
    expect(pruneCandidates(list)).toEqual([]);
  });

  it('returns nothing for an empty listing', () => {
    expect(pruneCandidates([])).toEqual([]);
  });
});

describe('retentionCandidates', () => {
  const entry = (fileId: string, id: string, day: number, account = 'acct-a') => ({
    ...sessionSummary({
      id,
      ynabAccountId: account,
      createdAt: new Date(Date.UTC(2026, 0, day)).toISOString(),
      status: 'imported' as const,
    }),
    fileId,
  });

  it('passes over a file whose name is not its id: never offered, never ranked', () => {
    const list = [
      entry('z-only', 'z-only', 1, 'acct-z'),
      entry('stray', 'z-only', 0, 'acct-a'), // claims Z's id
      ...[2, 3, 4, 5].map((d) => entry(`a${d}`, `a${d}`, d)),
    ];
    const { candidates, strays } = retentionCandidates(list);
    expect(strays).toBe(1);
    expect(candidates.map((c) => c.fileId)).toEqual(['a2']);
  });

  it('a duplicate of a session does not count toward the three kept', () => {
    const list = [
      ...[1, 2, 3, 4].map((d) => entry(`a${d}`, `a${d}`, d)),
      entry('a4 copy', 'a4', 4),
      { ...entry('a5', 'a5', 5), status: 'pending_review' as const },
    ];
    const { candidates, strays } = retentionCandidates(list);
    expect(strays).toBe(1);
    expect(candidates.map((c) => c.fileId)).toEqual(['a1']);
  });
});
