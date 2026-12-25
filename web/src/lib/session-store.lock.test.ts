// @vitest-environment node
/**
 * Real-disk proof that `mutateSession` holds its lock across the whole read → mutate → write
 * critical section (Task 1 review follow-up).
 *
 * `session-store.test.ts` mocks `@sync/session-writer` with a shared in-memory object — every
 * `loadSyncSession` call returns the SAME reference, so it cannot distinguish a locked
 * read-modify-write from an unlocked one (both end up mutating the one shared object either
 * way). This file mocks ONLY `@/lib/project-root` (→ a fresh `mkdtemp`'d root per test) and lets
 * `readSession`/`writeSyncSession` hit the REAL filesystem, so a race would show up exactly as
 * it does in production: a stale in-memory snapshot silently overwriting a concurrent write.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { session, candidateRow, pendingRow, splitLine } from '@sync/test-support';
import { writeJsonAtomic } from '@sync/write-json-atomic';
import type { SyncDecisionStore } from '@sync/sync-decisions';
import type { SyncSession } from '@sync/types';
import { logCapture } from '@/lib/test-support/log-capture';
import { ApiError } from './api-errors';

const current = vi.hoisted(() => ({ root: '' }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));

import {
  mutateSession,
  updateTransaction,
  loadSession,
  closeSupersededSessionsFor,
} from './session-store';

const sessionFile = () => path.join(current.root, 'data', 'sessions', 's1.json');
const onDisk = async () => JSON.parse(await readFile(sessionFile(), 'utf-8')) as SyncSession;

beforeEach(async () => {
  current.root = await mkdtemp(path.join(tmpdir(), 'session-store-lock-'));
  await mkdir(path.dirname(sessionFile()), { recursive: true });
  await writeJsonAtomic(
    sessionFile(),
    session({ id: 's1', newTransactions: [candidateRow({ rowId: 'new-1', memo: null })] })
  );
});

afterEach(async () => {
  await rm(current.root, { recursive: true, force: true });
});

describe('mutateSession — real-disk lock proof', () => {
  it('serializes a slow mutation against a concurrent updateTransaction — both changes land', async () => {
    // Start the slow mutation but don't await it yet — it's the one that "spends seconds in
    // YNAB round-trips" in the real import route.
    const slow = mutateSession('s1', async (s) => {
      await new Promise((r) => setTimeout(r, 25));
      // Not a status flip: a finished session now refuses a row edit (409), which is covered in
      // the route's `route.immutable.test.ts`. This test is about the lock, so any field will do.
      s.ynabAccountName = 'Renamed under the lock';
    });
    // If the lock doesn't hold, this PATCH-equivalent read races the slow mutation's stale
    // in-memory snapshot and its write either gets lost (memo missing) or clobbers the slow
    // mutation's change (account name missing) depending on write order.
    await updateTransaction('s1', 'new-1', { memo: 'kept' });
    await slow;

    const saved = await onDisk();
    expect(saved.ynabAccountName).toBe('Renamed under the lock');
    expect(saved.newTransactions[0]?.memo).toBe('kept');
  });

  it('skipWrite() leaves the file untouched', async () => {
    await mutateSession('s1', async (s, ctx) => {
      s.status = 'closed';
      ctx.skipWrite();
    });

    // mtime-based assertions are a known CI flake here (resolution gotchas) — the on-disk
    // content is what actually proves skipWrite worked: had the write NOT been skipped, this
    // would read back 'closed' instead of the builder's default.
    expect((await onDisk()).status).toBe('pending_review');
  });

  it('a throwing callback writes nothing', async () => {
    await expect(
      mutateSession('s1', async (s) => {
        s.status = 'closed';
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    expect((await onDisk()).status).toBe('pending_review');
  });
});

describe('approval demotion on patch', () => {
  it('demotes an approved row to pending on disk when a patch removes its only categorization', async () => {
    await writeJsonAtomic(
      sessionFile(),
      session({
        id: 's1',
        newTransactions: [
          candidateRow({
            rowId: 'new-1',
            reviewStatus: 'approved',
            categoryId: null,
            categoryName: null,
            splitLines: [
              splitLine({ lineId: 'l1', amount: -60000, categoryId: 'cat-1' }),
              splitLine({ lineId: 'l2', amount: -40000, categoryId: 'cat-2' }),
            ],
          }),
        ],
      })
    );

    await updateTransaction('s1', 'new-1', { splitLines: null });

    const saved = await onDisk();
    expect(saved.newTransactions[0]?.reviewStatus).toBe('pending');
    expect(saved.newTransactions[0]?.splitLines).toBeNull();
  });

  it('leaves a pending row approved when a patch approves it and it genuinely has a category', async () => {
    await writeJsonAtomic(
      sessionFile(),
      session({
        id: 's1',
        newTransactions: [
          candidateRow({
            rowId: 'new-1',
            reviewStatus: 'pending',
            categoryId: 'cat-1',
            categoryName: 'Groceries',
          }),
        ],
      })
    );

    await updateTransaction('s1', 'new-1', { reviewStatus: 'approved' });

    const saved = await onDisk();
    expect(saved.newTransactions[0]?.reviewStatus).toBe('approved');
  });
});

describe('typed store errors', () => {
  it('rejects a traversal id with a 400 ApiError that does not echo it', async () => {
    const err = await loadSession('../etc').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).message).not.toContain('etc');
  });

  it('reports an unknown rowId as a 404 ApiError', async () => {
    const err = await updateTransaction('s1', 'nope', { memo: 'x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(404);
  });
});

describe('closeSupersededSessionsFor', () => {
  const log = logCapture();
  beforeEach(async () => {
    await log.start();
    await rm(sessionFile(), { force: true });
  });
  afterEach(async () => {
    await log.stop();
  });
  const writeSession = async (s: SyncSession) =>
    writeJsonAtomic(path.join(current.root, 'data', 'sessions', `${s.id}.json`), s);
  const readSession = async (id: string) =>
    JSON.parse(
      await readFile(path.join(current.root, 'data', 'sessions', `${id}.json`), 'utf-8')
    ) as SyncSession;

  it('carries the latest edits of the session a retry completes into the retry’s session', async () => {
    const row = () => candidateRow({ rowId: 'new-1', memo: null });
    await writeSession(
      session({
        id: 's-partial',
        createdAt: '2026-05-01T10:00:00.000Z',
        newTransactions: [{ ...row(), memo: 'saved late', reviewStatus: 'approved' }],
      })
    );
    await writeSession(
      session({
        id: 's-retry',
        createdAt: '2026-05-03T10:00:00.000Z',
        retryOf: 's-partial',
        newTransactions: [row()],
      })
    );

    await closeSupersededSessionsFor('s-retry');

    expect((await readSession('s-retry')).newTransactions[0]).toMatchObject({
      memo: 'saved late',
      reviewStatus: 'approved',
    });
    expect((await readSession('s-partial')).status).toBe('closed');
  });

  describe('a retry’s session, until the partly synced one has handed over', () => {
    const row = () => candidateRow({ rowId: 'new-1', memo: null });
    const partial = (over: Partial<SyncSession> = {}) =>
      session({
        id: 's-partial',
        createdAt: '2026-05-01T10:00:00.000Z',
        newTransactions: [{ ...row(), memo: 'saved late', reviewStatus: 'approved' }],
        ...over,
      });
    const retry = () =>
      session({
        id: 's-retry',
        createdAt: '2026-05-03T10:00:00.000Z',
        retryOf: 's-partial',
        newTransactions: [{ ...row(), reviewStatus: 'approved' }],
      });
    const retried = async () => (await readSession('s-retry')).newTransactions[0];

    it.each(['before the close', 'at the same time'])(
      'an approval withdrawn in it %s stays withdrawn, beside the late edit',
      async (when) => {
        await writeSession(partial());
        await writeSession(retry());

        const withdraw = () => updateTransaction('s-retry', 'new-1', { reviewStatus: 'pending' });
        if (when === 'before the close') {
          await withdraw();
          await closeSupersededSessionsFor('s-retry');
        } else {
          await Promise.all([closeSupersededSessionsFor('s-retry'), withdraw()]);
        }

        expect(await retried()).toMatchObject({ memo: 'saved late', reviewStatus: 'pending' });
        expect(await readSession('s-retry')).not.toHaveProperty('retryOf');
        expect(await readSession('s-partial')).toMatchObject({
          status: 'closed',
          superseded: true,
        });
      }
    );

    it('a row the partly synced one imported meanwhile is never offered again', async () => {
      await writeSession(
        partial({
          status: 'imported',
          newTransactions: [{ ...row(), reviewStatus: 'imported' }],
        })
      );
      await writeSession(retry());

      await closeSupersededSessionsFor('s-retry');

      expect((await retried())?.reviewStatus).toBe('imported');
      expect((await readSession('s-partial')).status).toBe('imported');
    });

    it('an approval of a match withdrawn late in the partly synced one stays withdrawn', async () => {
      const match = pendingRow({ rowId: 'upd-1' });
      await writeSession(partial({ pendingUpdates: [{ ...match, reviewStatus: 'pending' }] }));
      await writeSession({
        ...retry(),
        pendingUpdates: [{ ...match, reviewStatus: 'approved' }],
      });

      await closeSupersededSessionsFor('s-retry');

      expect((await readSession('s-retry')).pendingUpdates[0]?.reviewStatus).toBe('pending');
    });

    it('a row un-ignored in the partly synced one meanwhile is back in review', async () => {
      await writeSession(partial());
      await writeSession({
        ...retry(),
        newTransactions: [],
        ignoredRows: [{ side: 'new', row: { ...row(), rowId: 'new-7' } }],
      });

      await closeSupersededSessionsFor('s-retry');

      const saved = await readSession('s-retry');
      expect(saved.newTransactions).toMatchObject([
        { rowId: 'new-7', memo: 'saved late', reviewStatus: 'approved' },
      ]);
      expect(saved.ignoredRows).toEqual([]);
      expect(saved.stats).toMatchObject({ new: 1, ignored: 0 });
    });

    it('a row skipped in the partly synced one stays ignored', async () => {
      await writeSession(partial({ newTransactions: [{ ...row(), reviewStatus: 'skipped' }] }));
      const ignoredRows = [{ side: 'new' as const, row: { ...row(), rowId: 'new-7' } }];
      await writeSession({ ...retry(), newTransactions: [], ignoredRows });

      await closeSupersededSessionsFor('s-retry');

      const saved = await readSession('s-retry');
      expect(saved.newTransactions).toEqual([]);
      expect(saved.ignoredRows).toEqual(ignoredRows);
    });

    it('is edited as it stands when the partly synced one is gone', async () => {
      await writeSession(retry());

      await updateTransaction('s-retry', 'new-1', { memo: 'typed' });

      expect(await retried()).toMatchObject({ memo: 'typed' });
      expect(await readSession('s-retry')).not.toHaveProperty('retryOf');
    });

    it('refuses an edit while the partly synced one cannot be read', async () => {
      await writeSession({ ...partial(), schemaVersion: 999 });
      await writeSession(retry());

      await expect(updateTransaction('s-retry', 'new-1', { memo: 'typed' })).rejects.toThrow();
      expect(await readSession('s-retry')).toEqual(retry());
    });

    it('hands over a chain of retries, oldest first', async () => {
      await writeSession(partial());
      await writeSession(retry());
      await writeSession(
        session({ ...retry(), id: 's-last', retryOf: 's-retry', createdAt: '2026-05-04T10:00:00Z' })
      );

      await updateTransaction('s-last', 'new-1', { reviewStatus: 'pending' });

      expect((await readSession('s-last')).newTransactions[0]).toMatchObject({
        memo: 'saved late',
        reviewStatus: 'pending',
      });
      expect((await readSession('s-partial')).status).toBe('closed');
      expect((await readSession('s-retry')).status).toBe('closed');
    });
  });

  it.each([
    ['holds a row of the missing dates', '2026-02-10', 'approved', 'pending_review'],
    ['holds only rows that were fetched again', '2025-12-10', 'approved', 'closed'],
    ['imported its row of the missing dates', '2026-02-10', 'imported', 'closed'],
  ] as const)(
    'a partly synced session meets an older review that %s',
    async (_what, date, reviewStatus, status) => {
      const base = candidateRow({ rowId: 'new-1' });
      const older = { ...base, provider: { ...base.provider, date }, reviewStatus };
      await writeSession(
        session({ id: 's-full', createdAt: '2026-05-01T10:00:00Z', newTransactions: [older] })
      );
      const partialSync = {
        succeededWindows: [{ start: '2025-11-01', end: '2026-01-31' }],
        missingWindows: [{ start: '2026-02-01', end: '2026-05-31' }],
        fetchedRows: [],
      };
      await writeSession(
        session({ id: 's-partial', createdAt: '2026-05-02T10:00:00Z', partialSync })
      );

      await closeSupersededSessionsFor('s-partial');
      expect((await readSession('s-full')).status).toBe(status);

      // Its retry covers those dates, so nothing is kept open any longer.
      await writeSession(
        session({ id: 's-retry', createdAt: '2026-05-03T10:00:00Z', retryOf: 's-partial' })
      );
      await closeSupersededSessionsFor('s-retry');
      expect((await readSession('s-full')).status).toBe('closed');
    }
  );

  it('leaves an older review only the rows no other session has, so none is imported twice', async () => {
    const newRow = (rowId: string, date: string, reviewStatus: 'approved' | 'imported') => {
      const base = candidateRow({ rowId });
      return { ...base, provider: { ...base.provider, date }, reviewStatus };
    };
    const match = pendingRow({ rowId: 'upd-1' });
    await writeSession(
      session({
        id: 's-full',
        createdAt: '2026-05-01T10:00:00Z',
        status: 'partially_imported',
        newTransactions: [
          newRow('new-1', '2025-12-10', 'approved'),
          newRow('new-2', '2025-12-11', 'imported'),
          newRow('new-3', '2026-02-10', 'approved'),
          newRow('new-4', '2025-07-10', 'approved'), // before the newer sync's dates
        ],
        pendingUpdates: [{ ...match, provider: { ...match.provider, date: '2025-12-12' } }],
      })
    );
    await writeSession(
      session({
        id: 's-partial',
        createdAt: '2026-05-02T10:00:00Z',
        partialSync: {
          succeededWindows: [{ start: '2025-11-01', end: '2026-01-31' }],
          missingWindows: [{ start: '2026-02-01', end: '2026-05-31' }],
          fetchedRows: [],
        },
      })
    );

    await closeSupersededSessionsFor('s-partial');

    const kept = await readSession('s-full');
    expect(kept.status).toBe('partially_imported');
    expect(kept.newTransactions.map((r) => r.rowId)).toEqual(['new-2', 'new-3', 'new-4']);
    expect(kept.pendingUpdates).toEqual([]);
    expect(kept.stats).toMatchObject({ new: 3, pendingMatches: 0 });
  });

  it('closes older open sessions of the same account via mutateSession and leaves newer, done, and other-account sessions untouched', async () => {
    await writeSession(
      session({
        id: 's-old-open',
        ynabAccountId: 'acct-1',
        createdAt: '2026-05-01T10:00:00.000Z',
        status: 'pending_review',
      })
    );
    await writeSession(
      session({
        id: 's-old-partial',
        ynabAccountId: 'acct-1',
        createdAt: '2026-05-02T10:00:00.000Z',
        status: 'partially_imported',
      })
    );
    await writeSession(
      session({
        id: 's-old-imported',
        ynabAccountId: 'acct-1',
        createdAt: '2026-04-30T10:00:00.000Z',
        status: 'imported',
        finishedAt: '2026-04-30T12:00:00.000Z',
      })
    );
    await writeSession(
      session({
        id: 's-other-acct',
        ynabAccountId: 'acct-2',
        ynabAccountName: 'Other Account',
        createdAt: '2026-05-01T10:00:00.000Z',
        status: 'pending_review',
      })
    );
    await writeSession(
      session({
        id: 's-newer',
        ynabAccountId: 'acct-1',
        createdAt: '2026-05-03T10:00:00.000Z',
        status: 'pending_review',
      })
    );

    const nowMs = Date.parse('2026-05-03T10:00:05.000Z');
    const closed = await closeSupersededSessionsFor('s-newer', nowMs);
    expect(closed.sort()).toEqual(['s-old-open', 's-old-partial']);

    const oldOpen = await readSession('s-old-open');
    expect(oldOpen.status).toBe('closed');
    expect(oldOpen.finishedAt).toBe('2026-05-03T10:00:05.000Z');
    expect(oldOpen.superseded).toBe(true);
    expect(oldOpen.ledgerCaptured).toBeUndefined();

    const oldPartial = await readSession('s-old-partial');
    expect(oldPartial.status).toBe('closed');
    expect(oldPartial.superseded).toBe(true);
    expect(oldPartial.ledgerCaptured).toBeUndefined();

    const oldImported = await readSession('s-old-imported');
    expect(oldImported.status).toBe('imported');
    expect(oldImported.finishedAt).toBe('2026-04-30T12:00:00.000Z');

    expect((await readSession('s-other-acct')).status).toBe('pending_review');
    expect((await readSession('s-newer')).status).toBe('pending_review');
  });

  it('waits behind an in-flight import on the older session: does not clobber imported or partially_imported rows', async () => {
    await writeSession(
      session({
        id: 's-old-full',
        ynabAccountId: 'acct-1',
        createdAt: '2026-05-01T10:00:00.000Z',
        status: 'pending_review',
        newTransactions: [candidateRow({ rowId: 'r1', reviewStatus: 'approved' })],
      })
    );
    await writeSession(
      session({
        id: 's-old-partial',
        ynabAccountId: 'acct-1',
        createdAt: '2026-05-02T10:00:00.000Z',
        status: 'pending_review',
        newTransactions: [candidateRow({ rowId: 'r2', reviewStatus: 'approved' })],
      })
    );
    await writeSession(
      session({
        id: 's-newer',
        ynabAccountId: 'acct-1',
        createdAt: '2026-05-03T10:00:00.000Z',
        status: 'pending_review',
      })
    );

    let releaseFull!: () => void;
    const fullGate = new Promise<void>((r) => {
      releaseFull = r;
    });
    const inFlightFull = mutateSession('s-old-full', async (s) => {
      await fullGate;
      s.status = 'imported';
      s.finishedAt = '2026-05-03T10:00:02.000Z';
      if (s.newTransactions[0]) s.newTransactions[0].reviewStatus = 'imported';
    });

    let releasePartial!: () => void;
    const partialGate = new Promise<void>((r) => {
      releasePartial = r;
    });
    const inFlightPartial = mutateSession('s-old-partial', async (s) => {
      await partialGate;
      s.status = 'partially_imported';
      if (s.newTransactions[0]) s.newTransactions[0].reviewStatus = 'imported';
    });

    const closePromise = closeSupersededSessionsFor(
      's-newer',
      Date.parse('2026-05-03T10:00:05.000Z')
    );
    releaseFull();
    releasePartial();
    await inFlightFull;
    await inFlightPartial;
    const closed = await closePromise;

    expect(closed).toEqual(['s-old-partial']);
    expect((await readSession('s-old-full')).status).toBe('imported');
    const partialAfter = await readSession('s-old-partial');
    expect(partialAfter.status).toBe('closed');
    expect(partialAfter.superseded).toBe(true);
    expect(partialAfter.newTransactions[0]?.reviewStatus).toBe('imported');
  });

  it('logs session.superseded_close_failed with SESSION_NOT_SAVED when closing one older session fails, and still closes the rest', async () => {
    await writeSession(
      session({
        id: 's-old-good',
        ynabAccountId: 'acct-1',
        createdAt: '2026-05-01T10:00:00.000Z',
        status: 'pending_review',
      })
    );
    await writeSession(
      session({
        id: 's-old.bad',
        ynabAccountId: 'acct-1',
        createdAt: '2026-05-02T10:00:00.000Z',
        status: 'pending_review',
      })
    );
    await writeSession(
      session({
        id: 's-newer',
        ynabAccountId: 'acct-1',
        createdAt: '2026-05-03T10:00:00.000Z',
        status: 'pending_review',
      })
    );

    // s-old.bad passes readSessionDirectory (fileId 's-old.bad') but fails mutateSession's
    // validateSessionId; s-old-good must still close and the failure must be logged.
    const closed = await closeSupersededSessionsFor(
      's-newer',
      Date.parse('2026-05-03T10:00:05.000Z')
    );
    expect(closed).toEqual(['s-old-good']);
    expect((await readSession('s-old-good')).status).toBe('closed');
    expect((await readSession('s-old.bad')).status).toBe('pending_review');

    const records = await log.records();
    const badRecord = records.find(
      (r) => r.event === 'session.superseded_close_failed' && r.sessionId === 's-old.bad'
    );
    expect(badRecord?.error?.code).toBe('SESSION_NOT_SAVED');

    // Missing newer session also logs session.superseded_close_failed and returns [].
    const missing = await closeSupersededSessionsFor('does-not-exist');
    expect(missing).toEqual([]);
    const allRecords = await log.records();
    const missingRecord = allRecords.find(
      (r) => r.event === 'session.superseded_close_failed' && r.sessionId === 'does-not-exist'
    );
    expect(missingRecord?.error?.code).toBe('SESSION_NOT_SAVED');
  });

  it('captures uncaptured reconciliation decisions when superseding a partially_imported session, without recording ignores', async () => {
    await writeSession(
      session({
        id: 's-old-partial',
        ynabAccountId: 'acct-1',
        createdAt: '2026-05-01T10:00:00.000Z',
        status: 'partially_imported',
        ledgerCaptured: false,
        newTransactions: [candidateRow({ rowId: 'new-1', reviewStatus: 'skipped' })],
        pendingUpdates: [pendingRow({ rowId: 'pend-1', reviewStatus: 'imported' })],
      })
    );
    await writeSession(
      session({
        id: 's-newer',
        ynabAccountId: 'acct-1',
        createdAt: '2026-05-02T10:00:00.000Z',
        status: 'pending_review',
      })
    );

    const closed = await closeSupersededSessionsFor(
      's-newer',
      Date.parse('2026-05-02T10:00:05.000Z')
    );
    expect(closed).toEqual(['s-old-partial']);

    const after = await readSession('s-old-partial');
    expect(after.status).toBe('closed');
    expect(after.superseded).toBe(true);
    expect(after.ledgerCaptured).toBe(true);

    const ledgerPath = path.join(current.root, 'data', 'sync-decisions.json');
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf-8')) as SyncDecisionStore;
    expect(ledger.decisions).toHaveLength(1);
    expect(ledger.ignored ?? []).toEqual([]);
  });

  it('logs store.capture_failed / STORE_CAPTURE_FAILED via captureWithNotices when ledger capture fails, and still closes the superseded session with ledgerCaptured: false', async () => {
    await writeSession(
      session({
        id: 's-old-partial',
        ynabAccountId: 'acct-1',
        createdAt: '2026-05-01T10:00:00.000Z',
        status: 'partially_imported',
        ledgerCaptured: false,
        pendingUpdates: [pendingRow({ rowId: 'pend-1', reviewStatus: 'imported' })],
      })
    );
    await writeSession(
      session({
        id: 's-newer',
        ynabAccountId: 'acct-1',
        createdAt: '2026-05-02T10:00:00.000Z',
        status: 'pending_review',
      })
    );

    // Make the ledger path a directory so updateDecisionStore fails with EISDIR.
    const ledgerPath = path.join(current.root, 'data', 'sync-decisions.json');
    await mkdir(ledgerPath, { recursive: true });

    const closed = await closeSupersededSessionsFor(
      's-newer',
      Date.parse('2026-05-02T10:00:05.000Z')
    );
    expect(closed).toEqual(['s-old-partial']);

    const after = await readSession('s-old-partial');
    expect(after.status).toBe('closed');
    expect(after.superseded).toBe(true);
    expect(after.ledgerCaptured).toBe(false);

    const records = await log.records();
    const captureRecord = records.find(
      (r) => r.event === 'store.capture_failed' && r.sessionId === 's-old-partial'
    );
    expect(captureRecord?.error?.code).toBe('STORE_CAPTURE_FAILED');
    expect(records.some((r) => r.event === 'session.superseded_close_failed')).toBe(false);
  });
});
