import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { session, candidateRow, pendingRow as sharedPendingRow } from '@sync/test-support';
import { createSessionStoreFake } from '@/test-support/session-store-fake';
import type {
  CloseRouteResponse,
  SyncSession,
  SyncSessionCandidate,
  SyncSessionPendingUpdate,
} from '@sync/types';
import type { KeptListener } from '@sync/store-file';

// Mock only the I/O boundaries — the real `decisionsForClose` + `providerKey` run, so this
// exercises the route's actual decision-building.
const mocks = vi.hoisted(() => ({
  session: null as SyncSession | null,
  saved: null as SyncSession | null,
  throwOnMutate: undefined as Error | undefined,
  // Typed parameter so `mock.calls[0][0]` is addressable (a no-arg signature types calls as `[][]`).
  captureDecisions: vi.fn(async (_drafts: unknown, _now?: number, _onKept?: KeptListener) => 0),
  captureIgnores: vi.fn(async (_drafts: unknown, _now?: number, _onKept?: KeptListener) => 0),
}));

// The project root a kept copy's path is named from (DECISIONS #134). Invented.
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => '/srv/israeli-bank-sync-for-ynab' }));

vi.mock('@/lib/session-store', () => createSessionStoreFake(mocks));

vi.mock('@/lib/sync-decisions-store', () => ({
  captureDecisions: mocks.captureDecisions,
  captureIgnores: mocks.captureIgnores,
}));

import { POST } from './route';
import { scheduleSessionPrune } from '@/lib/session-store';

function callClose(id = 's1') {
  return POST(routeRequest(`/api/sessions/${id}/close`, { method: 'POST' }), {
    params: Promise.resolve({ id }),
  });
}

// This describe's own defaults (`ynabAccountId`/`identifier`/`ynabTransaction.id` and the
// default `reviewStatus: 'skipped'`, deliberately NOT the shared 'pending') are asserted on
// directly by several tests below (the recorded-decision shape, the "all rejected" scenario),
// so they're pinned here rather than left to the shared builders' own defaults.
function makeSession(over: Partial<SyncSession> = {}): SyncSession {
  return session({
    id: 's1',
    createdAt: '2026-07-25T04:20:00.000Z',
    provider: 'visaCal',
    ynabAccountId: 'acct-7102',
    ynabAccountName: 'VISA - 7102 (S)',
    fetchDateRange: { start: '2026-06-25', end: '2026-07-25' },
    stats: { totalFetched: 8, matched: 6, pendingMatches: 2, new: 0, skipped: 0 },
    ...over,
  });
}

function pendingRow(over: Partial<SyncSessionPendingUpdate> = {}): SyncSessionPendingUpdate {
  return sharedPendingRow({
    provider: {
      date: '2026-07-19',
      amount: -187.36,
      description: 'פרטנר',
      identifier: '30000000950',
      type: 'normal',
    },
    ynabTransaction: {
      id: 'aa000007-0000-4000-8000-000000000007_2026-07-18',
      date: '2026-07-18',
      amount: -191330,
      payee_name: 'פרטנר',
      memo: null,
      import_id: null,
      cleared: 'uncleared',
    },
    payeeName: 'פרטנר',
    reviewStatus: 'skipped',
    ...over,
  });
}

function newRow(over: Partial<SyncSessionCandidate> = {}): SyncSessionCandidate {
  return candidateRow({
    provider: {
      date: '2026-07-06',
      amount: -120,
      description: 'bit',
      identifier: 'id-bit',
      type: 'normal',
    },
    payeeName: 'bit',
    reviewStatus: 'skipped',
    ...over,
  });
}

beforeEach(() => {
  mocks.session = null;
  mocks.saved = null;
  mocks.throwOnMutate = undefined;
  mocks.captureDecisions.mockReset().mockResolvedValue(0);
  mocks.captureIgnores.mockReset().mockResolvedValue(0);
});

describe('POST /api/sessions/[id]/close', () => {
  it('closes a review whose rows were all rejected (the stuck-review case)', async () => {
    mocks.session = makeSession({ pendingUpdates: [pendingRow(), pendingRow({ rowId: 'upd-2' })] });

    const res = await callClose();

    expect(res.status).toBe(200);
    expect(mocks.saved?.status).toBe('closed');
  });

  it('records a skipped pending update as an IGNORE against its YNAB row, not a reconciliation', async () => {
    mocks.session = makeSession({ pendingUpdates: [pendingRow()] });

    await callClose();

    expect(mocks.captureDecisions).toHaveBeenCalledTimes(1);
    expect(mocks.captureDecisions.mock.calls[0]?.[0]).toEqual([]);
    expect(mocks.captureIgnores.mock.calls[0]?.[0]).toEqual([
      {
        ynabAccountId: 'acct-7102',
        providerKey: '30000000950|2026-07-19',
        bankAmount: -187360,
        description: 'פרטנר',
        ynabTransactionId: 'aa000007-0000-4000-8000-000000000007_2026-07-18',
      },
    ]);
  });

  it('records a skipped new row as an IGNORE — Skip means never offer it again', async () => {
    mocks.session = makeSession({ newTransactions: [newRow()] });

    await callClose();

    expect(mocks.captureDecisions.mock.calls[0]?.[0]).toEqual([]);
    expect(mocks.captureIgnores.mock.calls[0]?.[0]).toEqual([
      {
        ynabAccountId: 'acct-7102',
        providerKey: 'id-bit|2026-07-06',
        bankAmount: -120000,
        description: 'bit',
      },
    ]);
  });

  it('records nothing for an UNTRIAGED row — leaving it is "not now", it comes back', async () => {
    mocks.session = makeSession({ newTransactions: [newRow({ reviewStatus: 'pending' })] });

    await callClose();

    expect(mocks.captureIgnores.mock.calls[0]?.[0]).toEqual([]);
  });

  it('still closes when recording the ignores fails (best-effort, like the reconciliations)', async () => {
    mocks.captureIgnores.mockReset().mockRejectedValue(new Error('disk full'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.session = makeSession({ newTransactions: [newRow()] });

    const res = await callClose();

    expect(res.status).toBe(200);
    expect(mocks.saved?.status).toBe('closed');
    expect(await res.json()).toMatchObject({ captureFailed: true });
  });

  it('still records an imported pending update a partial import left behind', async () => {
    // The only reason the capture stays on this route: a failed batch leaves the session
    // `pending_review` with some rows already imported, and those DO need reconciling.
    mocks.session = makeSession({ pendingUpdates: [pendingRow({ reviewStatus: 'imported' })] });

    await callClose();

    expect(mocks.captureDecisions.mock.calls[0]?.[0]).toEqual([
      {
        ynabAccountId: 'acct-7102',
        providerKey: '30000000950|2026-07-19',
        ynabTransactionId: 'aa000007-0000-4000-8000-000000000007_2026-07-18',
        bankAmount: -187360,
      },
    ]);
  });

  it('leaves untriaged rows undecided', async () => {
    mocks.session = makeSession({
      newTransactions: [newRow({ reviewStatus: 'pending' })],
      pendingUpdates: [pendingRow({ reviewStatus: 'pending' })],
    });

    await callClose();

    expect(mocks.captureDecisions.mock.calls[0]?.[0]).toEqual([]);
    expect(mocks.saved?.status).toBe('closed');
  });

  it('is idempotent — closing a finished session whose capture went through changes nothing', async () => {
    mocks.session = makeSession({
      status: 'closed',
      ledgerCaptured: true,
      pendingUpdates: [pendingRow()],
    });

    const res = await callClose();
    const body = (await res.json()) as { alreadyDone?: boolean };

    expect(res.status).toBe(200);
    expect(body.alreadyDone).toBe(true);
    expect(mocks.saved).toBeNull();
  });

  it('still retries the capture on an ALREADY-closed session whose capture is not known to have gone through', async () => {
    // The capture runs before the already-done short-circuit on purpose: otherwise the first
    // close flips the status, every later POST returns early, and a transient disk error
    // loses the reconciliation permanently with no way to retry it. A file from before the
    // record existed (no `ledgerCaptured`) is retried as it always was.
    mocks.session = makeSession({
      status: 'closed',
      pendingUpdates: [pendingRow({ reviewStatus: 'imported' })],
    });

    await callClose();

    expect(mocks.captureDecisions.mock.calls[0]?.[0]).toEqual([
      {
        ynabAccountId: 'acct-7102',
        providerKey: '30000000950|2026-07-19',
        ynabTransactionId: 'aa000007-0000-4000-8000-000000000007_2026-07-18',
        bankAmount: -187360,
      },
    ]);
  });

  it('reports captureFailed so a 0 count is not mistaken for success', async () => {
    mocks.captureDecisions.mockReset().mockRejectedValue(new Error('disk full'));
    mocks.session = makeSession({ pendingUpdates: [pendingRow({ reviewStatus: 'imported' })] });

    const body = (await (await callClose()).json()) as { captureFailed?: boolean };

    expect(body.captureFailed).toBe(true);
  });

  it("closes anyway when the capture fails — it is only a retry of the import route's", async () => {
    // The import route is the authoritative recorder and swallows its own capture failures.
    // Blocking "Finish review" here over a duplicate record would recreate the stuck review
    // this route exists to cure.
    mocks.captureDecisions.mockReset().mockRejectedValue(new Error('disk full'));
    mocks.session = makeSession({ pendingUpdates: [pendingRow({ reviewStatus: 'imported' })] });

    const res = await callClose();

    expect(res.status).toBe(200);
    expect(mocks.saved?.status).toBe('closed');
  });

  it('404s for a session that does not exist', async () => {
    const res = await callClose('nope');
    expect(res.status).toBe(404);
  });

  it('never echoes a raw error message in a 500', async () => {
    mocks.session = makeSession({ pendingUpdates: [pendingRow()] });
    mocks.throwOnMutate = new Error('token=hunter22');

    const res = await callClose();
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(500);
    expect(body).toEqual({ error: 'Failed to close session' });
  });
});

describe('POST /api/sessions/[id]/close — retention (DECISIONS #125)', () => {
  it('stamps when the review finished and schedules a background prune', async () => {
    vi.mocked(scheduleSessionPrune).mockClear();
    mocks.session = makeSession({ newTransactions: [], pendingUpdates: [] });
    const before = Date.now();

    const res = await callClose();

    expect(res.status).toBe(200);
    expect(Date.parse(mocks.saved!.finishedAt!)).toBeGreaterThanOrEqual(before);
    expect(scheduleSessionPrune).toHaveBeenCalledWith('close');
  });

  it('does not move the finish time of a session that was already done', async () => {
    mocks.session = makeSession({ status: 'imported', finishedAt: '2026-01-02T03:04:05.000Z' });
    await callClose();
    expect(mocks.session.finishedAt).toBe('2026-01-02T03:04:05.000Z');
  });
});

describe('POST /api/sessions/[id]/close — what the captures tell the person (DECISIONS #134)', () => {
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

  it('says nothing extra when the ledger took everything', async () => {
    mocks.session = makeSession({ newTransactions: [newRow()] });

    const body = (await (await callClose()).json()) as CloseRouteResponse;

    expect(body).toEqual({ status: 'closed', recorded: 0, captureFailed: false });
  });

  it('says the ledger capture failed, once, however many of its captures did', async () => {
    quiet();
    mocks.captureDecisions.mockReset().mockRejectedValue(new Error('EACCES'));
    mocks.captureIgnores.mockReset().mockRejectedValue(new Error('EACCES'));
    mocks.session = makeSession({ newTransactions: [newRow()] });

    const body = (await (await callClose()).json()) as CloseRouteResponse;

    expect(body).toMatchObject({ status: 'closed', captureFailed: true });
    expect(body.storeNotices).toEqual([{ store: 'ledger', kind: 'capture-failed' }]);
    expect(JSON.stringify(body)).not.toContain('EACCES');
  });

  it('names where a ledger it could not use was set aside, from the project root', async () => {
    mocks.captureIgnores
      .mockReset()
      .mockImplementation(async (_drafts: unknown, _now?: number, onKept?: KeptListener) => {
        onKept?.({
          kind: 'set-aside',
          path: '/srv/israeli-bank-sync-for-ynab/data/backups/sync-decisions.set-aside-2026-07-25T04-20-00-000Z.json',
        });
        return 1;
      });
    mocks.session = makeSession({ newTransactions: [newRow()] });

    const body = (await (await callClose()).json()) as CloseRouteResponse;

    expect(body).toMatchObject({ status: 'closed', recorded: 1, captureFailed: false });
    expect(body.storeNotices).toEqual([
      {
        store: 'ledger',
        kind: 'set-aside',
        keptPath: 'data/backups/sync-decisions.set-aside-2026-07-25T04-20-00-000Z.json',
      },
    ]);
    expect(JSON.stringify(body)).not.toContain('/srv/');
  });

  it('names the copy of a ledger that held a part it could not keep', async () => {
    mocks.captureDecisions
      .mockReset()
      .mockImplementation(async (_drafts: unknown, _now?: number, onKept?: KeptListener) => {
        onKept?.({
          kind: 'before-drop',
          path: '/srv/israeli-bank-sync-for-ynab/data/backups/sync-decisions.before-drop-2026-07-25T04-20-00-000Z.json',
        });
        return 0;
      });
    mocks.session = makeSession({ pendingUpdates: [pendingRow({ reviewStatus: 'imported' })] });

    const body = (await (await callClose()).json()) as CloseRouteResponse;

    expect(body.storeNotices).toEqual([
      {
        store: 'ledger',
        kind: 'before-drop',
        keptPath: 'data/backups/sync-decisions.before-drop-2026-07-25T04-20-00-000Z.json',
      },
    ]);
  });
});

describe('POST /api/sessions/[id]/close — the capture is recorded on the session', () => {
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

  it('records that the capture went through when it closes the session', async () => {
    mocks.session = makeSession({ newTransactions: [newRow()] });

    await callClose();

    expect(mocks.saved).toMatchObject({ status: 'closed', ledgerCaptured: true });
  });

  it('records that it did not, and still closes, when the capture failed', async () => {
    quiet();
    mocks.captureIgnores.mockReset().mockRejectedValue(new Error('EIO'));
    mocks.session = makeSession({ newTransactions: [newRow()] });

    await callClose();

    expect(mocks.saved).toMatchObject({ status: 'closed', ledgerCaptured: false });
  });

  it('never runs the capture again on a repeat close once it went through, so an ignore released since stays released', async () => {
    // The row was skipped here, recorded as an ignore, then Un-ignored from a newer session.
    // Re-running this session's capture would put that ignore back.
    mocks.session = makeSession({
      status: 'closed',
      ledgerCaptured: true,
      newTransactions: [newRow()],
    });

    const body = (await (await callClose()).json()) as CloseRouteResponse;

    expect(mocks.captureIgnores).not.toHaveBeenCalled();
    expect(mocks.captureDecisions).not.toHaveBeenCalled();
    expect(body).toEqual({
      status: 'closed',
      recorded: 0,
      captureFailed: false,
      alreadyDone: true,
    });
  });

  it('runs it again on a repeat close when it had failed, and records the success', async () => {
    mocks.session = makeSession({
      status: 'closed',
      ledgerCaptured: false,
      newTransactions: [newRow()],
    });

    await callClose();

    expect(mocks.captureIgnores).toHaveBeenCalledTimes(1);
    expect(mocks.saved).toMatchObject({ status: 'closed', ledgerCaptured: true });
  });

  it('writes nothing when the retry fails again', async () => {
    quiet();
    mocks.captureIgnores.mockReset().mockRejectedValue(new Error('EIO'));
    mocks.session = makeSession({
      status: 'closed',
      ledgerCaptured: false,
      newTransactions: [newRow()],
    });

    const body = (await (await callClose()).json()) as CloseRouteResponse;

    expect(body).toMatchObject({ captureFailed: true, alreadyDone: true });
    expect(mocks.saved).toBeNull();
  });

  it('skips recording ignores for a superseded session while still retrying reconciliations', async () => {
    mocks.captureDecisions.mockResolvedValue(1);
    mocks.session = makeSession({
      status: 'closed',
      superseded: true,
      ledgerCaptured: false,
      newTransactions: [newRow()],
      pendingUpdates: [pendingRow({ reviewStatus: 'imported' })],
    });

    const res = await callClose();
    const body = (await res.json()) as CloseRouteResponse;

    expect(res.status).toBe(200);
    expect(mocks.captureIgnores).not.toHaveBeenCalled();
    expect(mocks.captureDecisions).toHaveBeenCalledTimes(1);
    expect(body).toMatchObject({
      status: 'closed',
      recorded: 1,
      captureFailed: false,
      alreadyDone: true,
    });
    expect(mocks.saved).toMatchObject({ ledgerCaptured: true });
  });
});
