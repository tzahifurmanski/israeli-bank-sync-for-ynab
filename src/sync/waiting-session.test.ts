import {
  belongsToAccount,
  countWaitingRows,
  latestSession,
  waitingCountsOf,
  waitingSession,
  waitingSessions,
  withoutRowsFetchedAgain,
  type WaitingSessionInput,
} from './waiting-session.js';
import { candidateRow, pendingRow, session } from './test-support/index.js';

function s(
  over: Partial<WaitingSessionInput> & { id?: string } = {}
): WaitingSessionInput & { id: string } {
  return {
    id: 'a',
    ynabAccountId: 'acct-1',
    ynabAccountName: 'Acct 1',
    status: 'pending_review',
    createdAt: '2026-06-01T10:00:00.000Z',
    ...over,
  };
}

const ACCT = { id: 'acct-1', name: 'Acct 1' };

describe('belongsToAccount', () => {
  it('joins by id when the session has one, ignoring a differing name', () => {
    expect(belongsToAccount(s({ ynabAccountName: 'Renamed' }), ACCT)).toBe(true);
    expect(belongsToAccount(s({ ynabAccountId: 'other' }), ACCT)).toBe(false);
  });

  it('falls back to the name for a session written before the id field existed', () => {
    expect(belongsToAccount(s({ ynabAccountId: '' }), ACCT)).toBe(true);
    expect(belongsToAccount(s({ ynabAccountId: '', ynabAccountName: 'Else' }), ACCT)).toBe(false);
  });

  it('without a name, an id-less session never joins', () => {
    expect(belongsToAccount(s({ ynabAccountId: '' }), { id: 'acct-1' })).toBe(false);
  });
});

describe('waitingSession', () => {
  it('returns the only open session', () => {
    expect(waitingSession([s({ id: 'one' })], ACCT)?.id).toBe('one');
  });

  it('returns null when the account has no session', () => {
    expect(waitingSession([], ACCT)).toBeNull();
    expect(waitingSession([s({ ynabAccountId: 'other' })], ACCT)).toBeNull();
  });

  it('two open sessions: the NEWER one wins, whatever the input order', () => {
    const older = s({ id: 'older', createdAt: '2026-06-01T10:00:00.000Z' });
    const newer = s({ id: 'newer', createdAt: '2026-06-03T10:00:00.000Z' });
    expect(waitingSession([older, newer], ACCT)?.id).toBe('newer');
    expect(waitingSession([newer, older], ACCT)?.id).toBe('newer');
  });

  it('newer DONE + older open: the older is superseded, nothing waits', () => {
    const older = s({ id: 'older', createdAt: '2026-06-01T10:00:00.000Z' });
    for (const status of ['imported', 'closed'] as const) {
      const newer = s({ id: 'newer', status, createdAt: '2026-06-03T10:00:00.000Z' });
      expect(waitingSession([older, newer], ACCT)).toBeNull();
    }
  });

  it('newer open + older done: the newer waits', () => {
    const older = s({ id: 'older', status: 'imported', createdAt: '2026-06-01T10:00:00.000Z' });
    const newer = s({ id: 'newer', createdAt: '2026-06-03T10:00:00.000Z' });
    expect(waitingSession([older, newer], ACCT)?.id).toBe('newer');
  });

  it('a partially_imported latest session still waits', () => {
    expect(waitingSession([s({ status: 'partially_imported' })], ACCT)).not.toBeNull();
  });

  it('on an identical createdAt prefers the open session (never hides work)', () => {
    const done = s({ id: 'done', status: 'imported' });
    const open = s({ id: 'open' });
    expect(waitingSession([done, open], ACCT)?.id).toBe('open');
    expect(waitingSession([open, done], ACCT)?.id).toBe('open');
  });

  it('resolves an id-less session by name', () => {
    const legacy = s({ id: 'legacy', ynabAccountId: '' });
    expect(waitingSession([legacy], ACCT)?.id).toBe('legacy');
  });

  it('orders an unparseable createdAt as a plain string, as the dashboard always has', () => {
    const good = s({ id: 'good', createdAt: '2026-06-01T10:00:00.000Z' });
    const bad = s({ id: 'bad', createdAt: 'garbage' });
    expect(waitingSession([good, bad], ACCT)?.id).toBe('bad');
  });
});

describe('waitingSessions (every account, DECISIONS #131)', () => {
  it("returns each account's waiting session once, in input order, and skips a superseded open one", () => {
    const a1 = s({ id: 'a-new', ynabAccountId: 'acct-a', createdAt: '2026-06-03T10:00:00.000Z' });
    const a0 = s({ id: 'a-old', ynabAccountId: 'acct-a', createdAt: '2026-06-01T10:00:00.000Z' });
    const b = s({ id: 'b', ynabAccountId: 'acct-b', createdAt: '2026-06-02T10:00:00.000Z' });
    expect(waitingSessions([a1, b, a0]).map((x) => x.id)).toEqual(['a-new', 'b']);
    expect(waitingSessions([a0, a1, b]).map((x) => x.id)).toEqual(['a-new', 'b']);
  });

  it('leaves out an account whose latest session is done, even when an older one is open', () => {
    const open = s({ id: 'open', createdAt: '2026-06-01T10:00:00.000Z' });
    const done = s({ id: 'done', status: 'closed', createdAt: '2026-06-02T10:00:00.000Z' });
    expect(waitingSessions([done, open])).toEqual([]);
  });

  it('groups a summary without an account id by its name, apart from the id-bearing ones', () => {
    const legacy = s({ id: 'legacy', ynabAccountId: '', ynabAccountName: 'Legacy 7105' });
    const other = s({ id: 'other', ynabAccountId: 'acct-1' });
    expect(waitingSessions([legacy, other]).map((x) => x.id)).toEqual(['legacy', 'other']);
  });

  it('returns nothing for no sessions', () => {
    expect(waitingSessions([])).toEqual([]);
  });
});

describe('countWaitingRows / waitingCountsOf', () => {
  it('counts every row not yet imported (a skipped row still waits for the session to be closed)', () => {
    const counts = countWaitingRows(
      session({
        newTransactions: [
          candidateRow({ rowId: 'n1', reviewStatus: 'pending' }),
          candidateRow({ rowId: 'n2', reviewStatus: 'approved' }),
          candidateRow({ rowId: 'n3', reviewStatus: 'imported' }),
          candidateRow({ rowId: 'n4', reviewStatus: 'skipped' }),
        ],
        pendingUpdates: [
          pendingRow({ rowId: 'p1', reviewStatus: 'approved' }),
          pendingRow({ rowId: 'p2', reviewStatus: 'imported' }),
        ],
      })
    );
    expect(counts).toEqual({ new: 3, pendingUpdates: 1 });
  });

  it('waitingCountsOf prefers the live count and falls back to the sync-time stats', () => {
    const stats = { new: 5, pendingMatches: 2 };
    expect(waitingCountsOf({ stats, waiting: { new: 1, pendingUpdates: 0 } })).toEqual({
      new: 1,
      pendingUpdates: 0,
    });
    expect(waitingCountsOf({ stats })).toEqual({ new: 5, pendingUpdates: 2 });
  });
});

describe('latestSession', () => {
  it('returns null when the account has no session', () => {
    expect(latestSession([], ACCT)).toBeNull();
    expect(latestSession([s({ ynabAccountId: 'other' })], ACCT)).toBeNull();
  });

  it('returns the newest session of ANY status', () => {
    const older = s({ id: 'older', createdAt: '2026-06-01T10:00:00.000Z' });
    const newerDone = s({
      id: 'newer-done',
      status: 'imported',
      createdAt: '2026-06-03T10:00:00.000Z',
    });
    expect(latestSession([older, newerDone], ACCT)?.id).toBe('newer-done');
    expect(latestSession([newerDone, older], ACCT)?.id).toBe('newer-done');
  });

  it('on an identical createdAt the open session wins, whatever the input order', () => {
    const done = s({ id: 'done', status: 'closed' });
    const open = s({ id: 'open' });
    expect(latestSession([done, open], ACCT)?.id).toBe('open');
    expect(latestSession([open, done], ACCT)?.id).toBe('open');
  });

  it('on an identical createdAt and identical doneness the first one seen stays', () => {
    const a = s({ id: 'first' });
    const b = s({ id: 'second' });
    expect(latestSession([a, b], ACCT)?.id).toBe('first');
  });
});

describe('withoutRowsFetchedAgain', () => {
  const partial = {
    succeededWindows: [{ start: '2025-11-01', end: '2026-01-31' }],
    missingWindows: [{ start: '2026-02-01', end: '2026-05-31' }],
    fetchedRows: [],
  };
  const older = (...rows: Array<[date: string, reviewStatus?: 'approved' | 'imported']>) => {
    const base = candidateRow();
    return session({
      newTransactions: rows.map(([date, reviewStatus = 'approved']) => ({
        ...base,
        rowId: date,
        provider: { ...base.provider, date },
        reviewStatus,
      })),
    });
  };
  const kept = (s: ReturnType<typeof older>): string[] | undefined =>
    withoutRowsFetchedAgain(s, partial)?.newTransactions.map((r) => r.rowId);

  it('drops only waiting rows of the fetched dates, both ends included', () => {
    expect(
      kept(
        older(
          ['2025-10-31'], // before the newer sync's dates: nobody else has it
          ['2025-11-01'],
          ['2025-12-15', 'imported'],
          ['2026-01-31'],
          ['2026-02-01'],
          ['2026-05-31']
        )
      )
    ).toEqual(['2025-10-31', '2025-12-15', '2026-02-01', '2026-05-31']);
  });

  it('drops a match of the fetched dates too, and counts what is left', () => {
    const match = pendingRow();
    const s = {
      ...older(['2026-02-01']),
      pendingUpdates: [{ ...match, provider: { ...match.provider, date: '2025-12-01' } }],
    };
    expect(withoutRowsFetchedAgain(s, partial)).toMatchObject({
      pendingUpdates: [],
      stats: { new: 1, pendingMatches: 0 },
    });
  });

  it('is null when no row of the missing dates waits', () => {
    expect(kept(older(['2025-10-31'], ['2025-12-15'], ['2026-02-01', 'imported']))).toBeUndefined();
  });
});
